    // -------------------------------------------------------------------------
    // Reactive Fleet + Live Voice Call Store (`DotsClientStore`)
    // -------------------------------------------------------------------------

    function normalizeCallState(raw, fallback = 'listening') {
      const s = String(raw ?? '').trim().toLowerCase();
      if (!s) return fallback;
      if (s === 'fast_speaking' || s === 'speaking') return 'speaking';
      if (s === 'listening') return 'listening';
      if (s === 'connecting') return 'connecting';
      if (s === 'prewarming' || s === 'pre_warming') return 'prewarming';
      if (s === 'deep_running') return 'deep_running';
      if (s === 'muted') return 'muted';
      if (s === 'hold' || s === 'held') return 'hold';
      if (s === 'ended') return 'ended';
      if (s === 'idle') return 'idle';
      return fallback;
    }

    // Broadcasts can close an input, but only a successful response to this
    // tab's latest explicit request can open it. Never replay a stale pause.
    function remoteCaptureStops(call, payload) {
      const stops = {};
      for (const [action, flag, value] of [
        ['mute', 'muted', payload.muted], ['hold', 'onHold', payload.held ?? payload.onHold],
      ]) {
        const key = action + 'Control';
        const seq = payload[action + 'Seq'] ?? 0;
        if (typeof value !== 'boolean' || !Number.isSafeInteger(seq) || seq <= (call[key]?.seq ?? -1)) continue;
        if (!value) {
          // A newer release from another surface only advances our sequence.
          // Keep the owner's stop and allow one explicit retry to reconcile it.
          if (seq > 0) {
            stops[key] = { seq, target:call[flag], phase:call[flag] ? 'failed' : 'confirmed' };
            if (call[flag]) stops.pttActive = false;
          }
          continue;
        }
        stops[flag] = true;
        stops[key] = { seq, target:true, phase:'confirmed' };
        stops.pttActive = false;
      }
      return stops;
    }

    function formatBrainId(brain, fallback) {
      if (!brain) return fallback;
      if (typeof brain === 'string') return brain;
      if (brain.provider && brain.model) return `${brain.provider}/${brain.model}`;
      return fallback;
    }

    function readStoredPref(key, fallback) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const raw = window.localStorage.getItem(key);
          if (raw !== null) return JSON.parse(raw);
        }
      } catch {}
      return fallback;
    }

    const PINNED_MESSAGES_STORAGE_KEY = 'dsh.dots.pinnedMessageByBot';
    const FORBIDDEN_PREF_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

    function isSafePrefId(value) {
      if (typeof value !== 'string') return false;
      const clean = value.trim();
      return clean.length > 0 && clean.length <= 200 && !FORBIDDEN_PREF_KEYS.has(clean);
    }

    function normalizePinnedMessageMap(raw) {
      const out = {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      let count = 0;
      for (const [rawBotId, rawMsgId] of Object.entries(raw)) {
        if (count >= 200) break;
        if (!isSafePrefId(rawBotId) || !isSafePrefId(rawMsgId)) continue;
        out[rawBotId.trim()] = rawMsgId.trim();
        count += 1;
      }
      return out;
    }

    function readStoredPinnedMessages() {
      return normalizePinnedMessageMap(readStoredPref(PINNED_MESSAGES_STORAGE_KEY, null));
    }

    function writeStoredPinnedMessages(map) {
      const clean = normalizePinnedMessageMap(map);
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          if (Object.keys(clean).length === 0) {
            if (typeof window.localStorage.removeItem === 'function') {
              window.localStorage.removeItem(PINNED_MESSAGES_STORAGE_KEY);
            } else {
              window.localStorage.setItem(PINNED_MESSAGES_STORAGE_KEY, '{}');
            }
          } else {
            window.localStorage.setItem(PINNED_MESSAGES_STORAGE_KEY, JSON.stringify(clean));
          }
        }
      } catch {}
    }

    function writeStoredPref(key, value) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(key, JSON.stringify(value));
        }
      } catch {}
    }

    function createInitialCallState() {
      return {
        active: false,
        minimized: false,
        callId: null,
        botId: null,
        botName: '',
        botEmoji: '★',
        state: 'idle',
        startedAtMs: null,
        muted: false,
        onHold: false,
        pttActive: false,
        autoDeepEnabled: true,
        ttfaMs: null,
        sttModelId: null,
        ttsEngineId: 'browser-webspeech',
        ttsActualEngineId: 'browser-webspeech',
        ttsFallbackFrom: null,
        ttsFallbackReason: null,
        fastBrain: '',
        deepBrain: '',
        engines: [...DEFAULT_TTS_ENGINES],
        transcript: [],
        deepLanes: [],
        queuedAmendments: [],
        micLevel: 0,
        botLevel: 0,
        bargeInCount: 0,
        turnSeq: 0,
        error: null,
      };
    }

    function normalizeFrameType(type) {
      return String(type ?? '').trim().replace(/\//g, '.');
    }

    function sortBotsPrimeFirst(bots = []) {
      return [...bots].sort((a, b) => {
        if (a?.id === PRIME_BOT_ID) return -1;
        if (b?.id === PRIME_BOT_ID) return 1;
        return String(a?.name ?? '').localeCompare(String(b?.name ?? ''));
      });
    }

    function upsertById(list = [], item, prepend = false) {
      if (!item || !item.id) return list;
      const idx = list.findIndex(x => x?.id === item.id);
      if (idx >= 0) {
        const next = [...list];
        next[idx] = { ...next[idx], ...item };
        return next;
      }
      return prepend ? [item, ...list] : [...list, item];
    }

    // A follow frame can arrive before an earlier list/read response. Keep
    // new and advanced assignments, but honor removals on a fresh snapshot.
    function dotsMergeMissions(previous, incoming, botId = null, atRequest = previous) {
      const byId = new Map(previous.map(m => [m.id, m]));
      const seen = new Set();
      const result = incoming.filter(m => !botId || m.botId === botId).map(m => {
        seen.add(m.id);
        const live = byId.get(m.id);
        return live?.assignment && live.revision > m.revision ? live : m;
      });
      const initial = new Set(atRequest);
      for (const m of previous) {
        if ((botId && botId !== m.botId) || (m.assignment && !seen.has(m.id) && !initial.has(m))) result.push(m);
      }
      return result;
    }

    // A slow initial read or POST must not roll back a newer follow frame.
    function dotsMergeSettings(previous, incoming) {
      if (!incoming || incoming.revision < previous?.revision) return previous;
      return { ...previous, ...incoming };
    }

    // The settings endpoint replaces integrations as a unit. Reapply just the
    // fields edited here, including when another window changed a sibling.
    function dotsSettingsPatch(draft, base, current, originals, t) {
      const patch = { ...draft };
      const check = (key, before, now, value) => {
        const original = originals?.has(key) ? originals.get(key) : before;
        if (JSON.stringify(now) !== JSON.stringify(original) && JSON.stringify(now) !== JSON.stringify(value)) {
          throw Object.assign(new Error(t('settings.conflict')), { status: 409 });
        }
      };
      for (const [key, value] of Object.entries(draft)) {
        if (key !== 'integrations') {
          check(key, base[key], current[key], value);
          continue;
        }
        patch.integrations = structuredClone(current.integrations ?? {});
        for (const [section, entries] of Object.entries(value)) {
          for (const [field, next] of Object.entries(entries)) {
            const path = section + '.' + field;
            const before = base.integrations?.[section]?.[field];
            if (originals ? !originals.has(path) : JSON.stringify(next) === JSON.stringify(before)) continue;
            check(path, before, current.integrations?.[section]?.[field], next);
            (patch.integrations[section] ??= {})[field] = next;
          }
        }
      }
      return patch;
    }

    // In-memory only. Dots can unmount the entire chat on a visit to Today.
    // Key by message, and compare the exact card including labels, prices and availability.
    class DotsSurfaceDrafts {
      constructor() {
        this.items = new Map();
        this.timer = null;
      }

      read(botId, messageId, shape) {
        const item = this.items.get(JSON.stringify([botId, messageId]));
        if (item?.shape === shape && item.until > Date.now()) return item;
        return null;
      }

      save(botId, messageId, shape, state) {
        const key = JSON.stringify([botId, messageId]);
        const item = { ...state, botId, shape, until: Date.now() + 20 * 60 * 1000 };
        this.items.delete(key);
        this.items.set(key, item);
        while (this.items.size > 20) this.items.delete(this.items.keys().next().value);
        // Keep only a single timer across the whole panel.
        if (this.timer == null) this.prune();
        if (state.pending) {
          state.pending.then(result => {
            if (this.items.get(key) !== item) return;
            if (result.sent || [403, 404, 409].includes(result.status)) {
              this.clear(botId, messageId);
            } else {
              this.save(botId, messageId, shape, { draft: item.draft, phase: 'failed', status: result.status });
            }
          });
        }
      }

      clear(botId, messageId) {
        if (messageId != null) this.items.delete(JSON.stringify([botId, messageId]));
        else for (const [key, item] of this.items) {
          if (botId == null || item.botId === botId) this.items.delete(key);
        }
        if (!this.items.size && this.timer != null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
      }

      prune() {
        const now = Date.now();
        let next = Infinity;
        for (const [key, item] of this.items) {
          if (item.until <= now) this.items.delete(key);
          else next = Math.min(next, item.until);
        }
        this.timer = next === Infinity ? null : setTimeout(() => this.prune(), next - now);
        this.timer?.unref?.();
      }
    }

    class DotsClientStore {
      constructor({ fetchImpl, t } = {}) {
        this.fetchImpl = fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        this.hostTranslator = typeof t === 'function' ? t : DOTS_TRANSLATORS.en;
        this.t = key => resolveDotsTranslator(this, this.hostTranslator)(key);
        this.listeners = new Set();
        this.ttsChunkListeners = new Set();
        this.deepCardListeners = new Set();
        this.callLevelListeners = new Set();
        this._callLevels = { micLevel: 0, botLevel: 0 };
        this._lastCallControlError = null;
        this.stopEvents = null;
        this.toastTimer = null;
        this._dictationRetryTimers = [];
        this._attachmentQueues = new Map();
        this._memoryReads = new Map();
        this.surfaceDrafts = new DotsSurfaceDrafts();
        this._activeRunsByBot = new Map();
        this._completedRunIds = new Set();
        this._completedLaneGroupIds = new Set();
        this._pendingOptimisticByBot = new Map();
        this._reconciledOptToRealId = new Map();
        this._adoptedPendingRunIds = new Map();
        this._botCancelEpochs = new Map();
        this._globalCancelEpoch = 0;
        this._seq = 0;
        this.disposed = false;
        this.generation = 0;

        this.state = {
          interfaceLanguage: normalizeDotsLanguage(readStoredPref(DOTS_LANGUAGE_PREF, 'auto')),
          loading: true,
          loaded: false,
          streamConnected: false,
          globalPaused: false,
          pausedBots: [],
          bots: [],
          botDetailsById: {},
          templates: [],
          missions: [],
          approvals: [],
          deliveries: [],
          vaultSites: [],
          vaultLoaded: false,
          activeLanesByBot: {},
          uploadsByBot: {},
          previewAppearance: null,
          memory: {
            lifeGraphHits: [],
            botRecordsByBotId: {},
            remindersByBotId: {},
            snapshots: [],
            postcards: [],
          },
          audit: {
            events: [],
            chainVerification: { valid: null, count: 0 },
            runExplanation: null,
          },
          routing: {
            matrix: '',
            dailyCashUsd: 0,
            routes: [],
          },
          cloud: {
            connected: false,
            transport: 'offline',
            endpoint: '',
            configured: false,
            bridgeOnline: false,
            bridgeCapabilities: [],
            nodeId: null,
            waitingLocalBridge: [],
            lastSyncAt: null,
            outboxCount: 0,
            syncInFlight: false,
          },
          settings: {
            dotsEnabled: true,
            uiTheme: 'abyssal_whale',
            ambientTheme: 'abyssal_whale',
            chatFontSize: 'auto',
            fontSizePreset: 'auto',
            responseBrevity: 'concise',
            defaultBrevity: 'concise',
            responseTone: 'warm',
            defaultTone: 'warm',
            onboardingCompleted: false,
            globalPaused: false,
            defaultTimezone: 'UTC',
            billingPolicy: 'subscription_first',
            globalSoftCapDailyUsd: 1.0,
            globalMaxUsdPerDay: 5.0,
            globalMaxUsdPerMonth: 150.0,
            perTurnConfirmUsd: 0.5,
            globalMaxPingsPerHour: 3,
            globalMaxPingsPerDay: 12,
            globalMinPingSpacingMs: 600_000,
            quietHoursEnabled: true,
            quietHoursStart: '23:00',
            quietHoursEnd: '08:00',
            allowUrgentBreakthrough: false,
            defaultTtsEngineId: 'browser-webspeech',
            defaultFastBrain: '',
            defaultDeepBrain: '',
            autoDeepDefault: true,
            integrations: {},
            revision: 0,
          },
          activeView: 'bot',
          dotsSettingsSection: null,
          dotsTodayFocus: null,
          selectedBotId: readStoredPref('dsh.dots.lastBotId', null) || null,
          botTab: 'chat', // legacy alias
          rightPanelOpen: readStoredPref('dsh.dots.rightPanelOpen', true) !== false,
          rightPanelWidth: Math.max(268, Math.min(560, Number(readStoredPref('dsh.dots.rightPanelWidth', 336)) || 336)),
          rightPanelMode: 'chats', // 'chats' | 'profile' | 'call_detail'
          profileTab: 'activity', // 'activity' | 'memory' | 'customize'
          chatFolder: 'all', // 'all' | 'active' | 'fleet'
          activeCallDetailId: null,
          callDetailsById: {},
          callRecordsByBot: {},
          runtimeByBot: {},
          botActivityByBot: {},
          newBotModalOpen: false,
          chatMessagesByBot: {},
          chatHistoryLoadedByBot: {},
          pinnedMessageIdByBot: readStoredPinnedMessages(),
          runningBotIds: {},
          activeRunsByBot: {},
          replyTargetByBot: {},
          draftByBot: {},
          dictation: {
            available: false,
            hostAvailable: false,
            provider: 'none',
            providerId: null,
            providerLabel: null,
            modelId: null,
            language: 'auto',
            browserFallback: typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition),
          },
          call: createInitialCallState(),
          dive: {
            supported: null,
            capabilities: null,
            session: null,
            overlayOpen: false,
            overlay: {
              capsuleMode: 'normal',
              position: null,
              expandedActions: false,
              clickThrough: false,
              activeLayer: 'above_content',
              paletteColor: '#2563eb',
              strokeCount: 0,
              primitives: [],
            },
            autonomous: null,
          },
          toast: null,
        };
      }

      subscribe = (fn) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      };

      onTtsChunk(fn) {
        this.ttsChunkListeners.add(fn);
        return () => this.ttsChunkListeners.delete(fn);
      }

      onDeepCard(fn) {
        this.deepCardListeners.add(fn);
        return () => this.deepCardListeners.delete(fn);
      }

      onCallLevels(fn) {
        this.callLevelListeners.add(fn);
        return () => this.callLevelListeners.delete(fn);
      }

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
        }, tone === 'error' ? 5000 : 3200);
      }

      dismissToast() {
        clearTimeout(this.toastTimer);
        this.setState(prev => ({ ...prev, toast: null }));
      }

      async api(path, options = {}) {
        if (!this.fetchImpl) return null;
        const method = options.method ?? 'GET';
        const res = await this.fetchImpl(path, {
          method,
          ...(options.signal ? { signal: options.signal } : {}),
          headers: options.body !== undefined ? { 'content-type': 'application/json' } : undefined,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.ok === false) {
          const routeFailure = path === API.ROUTING && data?.ok === false && !data.error
            ? data.action === 'blocked_preflight'
              ? dotsText(this.t, 'The conversation exceeds this model’s cost limit. Try a different model.',
                'Для этой модели переписка превысит лимит стоимости. Выберите другую модель.')
              : dotsText(this.t, 'Could not change the model. Check access and spending limits.',
                'Не удалось сменить модель. Проверьте доступ и лимиты расходов.')
            : '';
          const msg = routeFailure || data?.error?.message || data?.error || `HTTP ${res.status}`;
          const err = new Error(String(msg));
          err.status = res.status;
          err.code = data?.error?.code;
          throw err;
        }
        return data;
      }

      start(subscribeFn) {
        this.generation += 1;
        if (typeof subscribeFn === 'function') {
          this.stopEvents = subscribeFn({
            baseline: (frame) => {
              this.setState(prev => ({ ...prev, streamConnected: true }));
              this.applyFrame(frame);
              void this.loadAll();
            },
            update: (frame) => {
              this.applyFrame(frame);
            },
            failed: () => {
              this.setState(prev => ({ ...prev, streamConnected: false }));
            },
          });
        }
        void this.loadAll();
      }

      dispose() {
        if (this.state.call.active) void this.endCall();
        this.disposed = true;
        this._memoryReads.clear();
        this.surfaceDrafts.clear();
        clearTimeout(this.toastTimer);
        for (const tid of this._dictationRetryTimers ?? []) clearTimeout(tid);
        this._dictationRetryTimers = [];
        this.listeners.clear();
        this.ttsChunkListeners.clear();
        this.deepCardListeners.clear();
        this.callLevelListeners.clear();
        try { this.stopEvents?.(); } catch {}
        this.stopEvents = null;
      }

      // -----------------------------------------------------------------------
      // Per-Bot Active Runs, Optimistic Reconciliation & Lane Helpers
      // -----------------------------------------------------------------------

      _markRunCompleted(runId) {
        const id = String(runId ?? '').trim();
        if (!id) return;
        if (this._completedRunIds.has(id)) this._completedRunIds.delete(id);
        this._completedRunIds.add(id);
        while (this._completedRunIds.size > 300) {
          const oldest = this._completedRunIds.values().next().value;
          this._completedRunIds.delete(oldest);
        }
      }

      _markLaneGroupCompleted(groupId) {
        const id = String(groupId ?? '').trim();
        if (!id) return;
        if (this._completedLaneGroupIds.has(id)) this._completedLaneGroupIds.delete(id);
        this._completedLaneGroupIds.add(id);
        while (this._completedLaneGroupIds.size > 150) {
          const oldest = this._completedLaneGroupIds.values().next().value;
          this._completedLaneGroupIds.delete(oldest);
        }
      }

      _recordOptReconciled(optId, realId) {
        if (!optId || !realId) return;
        if (this._reconciledOptToRealId.has(optId)) this._reconciledOptToRealId.delete(optId);
        this._reconciledOptToRealId.set(optId, realId);
        while (this._reconciledOptToRealId.size > 300) {
          const oldestKey = this._reconciledOptToRealId.keys().next().value;
          this._reconciledOptToRealId.delete(oldestKey);
        }
      }

      _recordPendingAdopted(pendingKey, runId) {
        if (!pendingKey || !runId) return;
        if (this._adoptedPendingRunIds.has(pendingKey)) this._adoptedPendingRunIds.delete(pendingKey);
        this._adoptedPendingRunIds.set(pendingKey, runId);
        while (this._adoptedPendingRunIds.size > 300) {
          const oldestKey = this._adoptedPendingRunIds.keys().next().value;
          this._adoptedPendingRunIds.delete(oldestKey);
        }
      }

      _getBotCancelEpoch(botId) {
        return this._globalCancelEpoch + (this._botCancelEpochs.get(botId) || 0);
      }

      _bumpBotCancelEpoch(botId) {
        if (!botId) return;
        this._botCancelEpochs.set(botId, (this._botCancelEpochs.get(botId) || 0) + 1);
      }

      _ensureActiveRunMap(botId) {
        let map = this._activeRunsByBot.get(botId);
        if (!map) {
          map = new Map();
          this._activeRunsByBot.set(botId, map);
        }
        return map;
      }

      _ensurePendingOptMap(botId) {
        let map = this._pendingOptimisticByBot.get(botId);
        if (!map) {
          map = new Map();
          this._pendingOptimisticByBot.set(botId, map);
        }
        return map;
      }

      _deleteActiveRunEntry(botId, key) {
        const map = this._activeRunsByBot.get(botId);
        if (!map) return;
        map.delete(key);
        if (map.size === 0) this._activeRunsByBot.delete(botId);
      }

      _clearBotActiveRuns(botId, { preservePending = false, markCompleted = false } = {}) {
        const map = this._activeRunsByBot.get(botId);
        if (!map) return;
        for (const [key, entry] of [...map.entries()]) {
          if (preservePending && entry?.isPending) continue;
          if (markCompleted) {
            if (entry?.runId) this._markRunCompleted(entry.runId);
            if (entry?.groupId) this._markLaneGroupCompleted(entry.groupId);
          }
          map.delete(key);
        }
        if (map.size === 0) this._activeRunsByBot.delete(botId);
      }

      _clearBotLaneRunEntries(botId, groupId = null) {
        const map = this._activeRunsByBot.get(botId);
        if (!map) return;
        if (groupId) {
          map.delete(`lane_group:${groupId}`);
        }
        for (const [key, entry] of [...map.entries()]) {
          if (groupId) {
            if (entry?.phase === 'lanes' && entry?.groupId === groupId) map.delete(key);
          } else if (entry?.phase === 'lanes' || key.startsWith('lane_group:')) {
            map.delete(key);
          }
        }
        if (map.size === 0) this._activeRunsByBot.delete(botId);
      }

      _syncRunningSnapshot(prev, botId) {
        const nextRunning = { ...prev.runningBotIds };
        const nextAct = { ...prev.botActivityByBot };
        const nextActiveRuns = { ...(prev.activeRunsByBot ?? {}) };
        const map = this._activeRunsByBot.get(botId);
        if (!map || map.size === 0) {
          delete nextRunning[botId];
          delete nextAct[botId];
          delete nextActiveRuns[botId];
          return {
            runningBotIds: nextRunning,
            botActivityByBot: nextAct,
            activeRunsByBot: nextActiveRuns,
          };
        }
        const entries = [...map.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0));
        const nonLaneEntries = entries.filter(e => e.phase !== 'lanes');
        const chosenAct = nonLaneEntries.length > 0
          ? nonLaneEntries[nonLaneEntries.length - 1]
          : entries[entries.length - 1];
        const nonLaneWithRunId = nonLaneEntries.filter(e => typeof e.runId === 'string' && e.runId);
        const anyWithRunId = entries.filter(e => typeof e.runId === 'string' && e.runId);
        const chosenRunEntry = nonLaneWithRunId.length > 0
          ? nonLaneWithRunId[nonLaneWithRunId.length - 1]
          : (anyWithRunId.length > 0 ? anyWithRunId[anyWithRunId.length - 1] : null);

        nextRunning[botId] = chosenRunEntry ? chosenRunEntry.runId : true;
        nextAct[botId] = {
          botId,
          ...(chosenAct.runId ? { runId: chosenAct.runId } : {}),
          ...(chosenAct.groupId ? { groupId: chosenAct.groupId } : {}),
          phase: chosenAct.phase || 'typing',
          ...(chosenAct.label ? { label: chosenAct.label } : {}),
          ...(chosenAct.route ? { route: chosenAct.route } : {}),
          ...(chosenAct.effort ? { effort: chosenAct.effort } : {}),
          ...(chosenAct.stage ? { stage: chosenAct.stage, toolCount: chosenAct.toolCount || 0 } : {}),
          startedAtMs: chosenAct.startedAtMs ?? Date.now(),
        };
        const plainObj = {};
        for (const e of entries) {
          plainObj[e.key] = { ...e };
        }
        nextActiveRuns[botId] = plainObj;
        return {
          runningBotIds: nextRunning,
          botActivityByBot: nextAct,
          activeRunsByBot: nextActiveRuns,
        };
      }

      _replyToMatchKey(rt) {
        const messageId = String(rt?.messageId ?? '').trim();
        if (!messageId) return '';
        return `${messageId}::${sliceUtf16Safe(String(rt?.quote ?? ''), REPLY_QUOTE_MAX_UNITS)}`;
      }

      _sortMessagesChrono(list = []) {
        return list
          .map((item, idx) => ({ item, idx }))
          .sort((a, b) => {
            const cmp = String(a.item?.createdAt ?? '').localeCompare(String(b.item?.createdAt ?? ''));
            return cmp !== 0 ? cmp : a.idx - b.idx;
          })
          .map(entry => entry.item)
          .slice(-200);
      }

      _mergeMessagePreservingReply(existing, incoming) {
        const existingReply = existing?.metadata?.replyTo;
        const incomingReply = incoming?.metadata?.replyTo;
        const hasAnyMeta = Boolean(existing?.metadata || incoming?.metadata || existingReply || incomingReply);
        if (!hasAnyMeta) {
          return { ...existing, ...incoming };
        }
        const mergedMetadata = {
          ...(existing?.metadata ?? {}),
          ...(incoming?.metadata ?? {}),
          ...(!incomingReply && existingReply ? { replyTo: existingReply } : {}),
        };
        return {
          ...existing,
          ...incoming,
          ...(Object.keys(mergedMetadata).length > 0 ? { metadata: mergedMetadata } : {}),
        };
      }

      _reconcileIncomingUserMessage(prevList = [], botId, msg, preferredOptId = null) {
        if (!msg || !msg.id) return prevList;
        const pendingMap = this._pendingOptimisticByBot.get(botId);
        const existingIdx = prevList.findIndex(m => m?.id === msg.id);
        if (existingIdx >= 0) {
          const next = [...prevList];
          next[existingIdx] = this._mergeMessagePreservingReply(next[existingIdx], msg);
          if (preferredOptId && preferredOptId !== msg.id) {
            const optIdx = next.findIndex(m => m?.id === preferredOptId);
            if (optIdx >= 0) {
              if (!next[existingIdx]?.metadata?.replyTo && next[optIdx]?.metadata?.replyTo) {
                next[existingIdx] = this._mergeMessagePreservingReply(next[optIdx], next[existingIdx]);
                next[existingIdx].id = msg.id;
                if (!msg.optimistic) delete next[existingIdx].optimistic;
              }
              next.splice(optIdx, 1);
            }
            if (pendingMap) {
              pendingMap.delete(preferredOptId);
              if (pendingMap.size === 0) this._pendingOptimisticByBot.delete(botId);
            }
            this._recordOptReconciled(preferredOptId, msg.id);
          }
          return this._sortMessagesChrono(next);
        }

        let matchedOptId = null;
        if (preferredOptId && prevList.some(m => m?.id === preferredOptId)) {
          matchedOptId = preferredOptId;
        }
        const msgRunId = msg.runId || msg.metadata?.runId || null;
        if (!matchedOptId && msgRunId && pendingMap) {
          for (const [optId, meta] of pendingMap.entries()) {
            if (meta?.runId && meta.runId === msgRunId && prevList.some(m => m?.id === optId && m.optimistic === true && m.role === 'user')) {
              matchedOptId = optId;
              break;
            }
          }
        }
        if (!matchedOptId) {
          const msgReplyKey = this._replyToMatchKey(msg?.metadata?.replyTo ?? msg?.replyTo);
          const msgAttCount = Array.isArray(msg?.attachments) ? msg.attachments.length : 0;
          const msgText = String(msg?.text ?? '');
          // Pass 1: strict match on text + replyToKey + attachmentsCount (prevents mixed reply/non-reply stealing!)
          for (const m of prevList) {
            if (!(m?.optimistic === true && m?.role === 'user')) continue;
            if (String(m?.text ?? '') !== msgText) continue;
            const optMeta = pendingMap?.get(m.id);
            const optReplyKey = optMeta ? optMeta.replyToKey : this._replyToMatchKey(m?.metadata?.replyTo ?? m?.replyTo);
            const optAttCount = optMeta ? optMeta.attachmentsCount : (Array.isArray(m?.attachments) ? m.attachments.length : 0);
            if (optReplyKey === msgReplyKey && optAttCount === msgAttCount) {
              matchedOptId = m.id;
              break;
            }
          }
          // Pass 2: fallback only when server omitted replyTo/attachments and no strict match existed
          if (!matchedOptId) {
            for (const m of prevList) {
              if (!(m?.optimistic === true && m?.role === 'user')) continue;
              if (String(m?.text ?? '') !== msgText) continue;
              const optMeta = pendingMap?.get(m.id);
              const optReplyKey = optMeta ? optMeta.replyToKey : this._replyToMatchKey(m?.metadata?.replyTo ?? m?.replyTo);
              if (msgReplyKey && optReplyKey !== msgReplyKey) continue;
              const optAttCount = optMeta ? optMeta.attachmentsCount : (Array.isArray(m?.attachments) ? m.attachments.length : 0);
              if (optAttCount !== msgAttCount && msgAttCount !== 0) continue;
              matchedOptId = m.id;
              break;
            }
          }
        }

        let next;
        if (matchedOptId) {
          const optIdx = prevList.findIndex(m => m?.id === matchedOptId);
          const optMsg = optIdx >= 0 ? prevList[optIdx] : null;
          const reconciled = optMsg
            ? this._mergeMessagePreservingReply({ metadata: optMsg.metadata }, msg)
            : msg;
          next = [...prevList];
          if (optIdx >= 0) next[optIdx] = reconciled;
          else next.push(reconciled);
          if (pendingMap) {
            pendingMap.delete(matchedOptId);
            if (pendingMap.size === 0) this._pendingOptimisticByBot.delete(botId);
          }
          this._recordOptReconciled(matchedOptId, msg.id);
        } else {
          next = upsertById(prevList, msg, false);
        }
        return this._sortMessagesChrono(next);
      }

      _isActiveLaneStatus(status) {
        return status === 'running' || status === 'steered' || status === 'queued';
      }

      _applyLaneGroupUpdate(prev, botId, grpObj, {
        groupId = null,
        activeFlag = undefined,
        rawLanesOverride = null,
        singleLane = null,
      } = {}) {
        const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
        const resolvedGroupId = groupId || grpObj?.groupId || null;
        const rawLanes = Array.isArray(rawLanesOverride)
          ? rawLanesOverride
          : (Array.isArray(grpObj?.lanes) ? grpObj.lanes : null);
        const isTerminal = activeFlag === false
          || grpObj?.status === 'completed'
          || grpObj?.status === 'cancelled'
          || grpObj?.status === 'failed'
          || Boolean(rawLanes && rawLanes.length === 0);

        if (isTerminal) {
          if (resolvedGroupId) this._markLaneGroupCompleted(resolvedGroupId);
          const curGrp = nextLanes[botId];
          if (!curGrp || !resolvedGroupId || curGrp.groupId === resolvedGroupId) {
            delete nextLanes[botId];
          }
          this._clearBotLaneRunEntries(botId, resolvedGroupId || (nextLanes[botId] ? null : undefined));
          if (!nextLanes[botId]) this._clearBotLaneRunEntries(botId, null);
          return { activeLanesByBot: nextLanes, syncRunning: true };
        }

        if (prev.globalPaused || prev.pausedBots?.includes(botId)) {
          return null;
        }

        if (rawLanes) {
          const nowMs = Date.now();
          const current = nextLanes[botId];
          const previous = current?.groupId === resolvedGroupId ? current : null;
          const created = Date.parse(grpObj?.createdAt);
          const normalized = rawLanes.map((l, idx) => ({
            ...l,
            id: l.id || l.laneId || `lane_${idx + 1}`,
            label: l.label || l.title || l.objective || l.query || `Lane ${idx + 1}`,
            status: l.status || l.state || 'running',
            startedAtMs: l.startedAtMs ?? previous?.lanes?.find(row => row.id === (l.id || l.laneId))?.startedAtMs ??
              (['running', 'steered'].includes(l.status || l.state) ? nowMs : null),
          }));
          const hasActive = normalized.some(l => this._isActiveLaneStatus(l.status));
          // A lane can finish one frame before the group begins synthesis.
          // Only a group terminal event closes a known running group.
          if (!hasActive && grpObj?.status !== 'running' && !grpObj?.synthesizing) {
            if (resolvedGroupId) this._markLaneGroupCompleted(resolvedGroupId);
            const curGrp = nextLanes[botId];
            if (!curGrp || !resolvedGroupId || curGrp.groupId === resolvedGroupId) {
              delete nextLanes[botId];
            }
            this._clearBotLaneRunEntries(botId, resolvedGroupId);
            if (!nextLanes[botId]) this._clearBotLaneRunEntries(botId, null);
            return { activeLanesByBot: nextLanes, syncRunning: true };
          }
          if (resolvedGroupId && this._completedLaneGroupIds.has(resolvedGroupId)) {
            return null;
          }
          nextLanes[botId] = {
            groupId: resolvedGroupId || `lg_${nowMs}`,
            status: grpObj?.status,
            synthesizing: grpObj?.synthesizing === true,
            synthesisStartedAtMs: grpObj?.synthesisStartedAtMs,
            targets: grpObj?.targets ?? previous?.targets,
            startedAtMs: grpObj?.startedAtMs ?? (Number.isFinite(created) ? created : previous?.startedAtMs ?? nowMs),
            lanes: normalized,
          };
          return { activeLanesByBot: nextLanes, syncRunning: false };
        }

        if (singleLane && (singleLane.laneId || singleLane.id)) {
          if (resolvedGroupId && this._completedLaneGroupIds.has(resolvedGroupId)) {
            return null;
          }
          const lid = singleLane.laneId || singleLane.id;
          const existing = nextLanes[botId] ?? {
            groupId: resolvedGroupId || `lg_${Date.now()}`,
            startedAtMs: Date.now(),
            lanes: [],
          };
          if (existing.groupId && this._completedLaneGroupIds.has(existing.groupId) && !resolvedGroupId) {
            return null;
          }
          const previous = existing.lanes.find(l => l.id === lid);
          const updated = upsertById(existing.lanes, {
            ...previous,
            ...singleLane,
            id: lid,
            label: singleLane.label || singleLane.title || previous?.label || lid,
            status: singleLane.status || singleLane.state || previous?.status || 'running',
            startedAtMs: singleLane.startedAtMs ?? previous?.startedAtMs ?? null,
          });
          if (!updated.some(l => this._isActiveLaneStatus(l.status))) {
            const doneGroupId = existing.groupId || resolvedGroupId;
            if (doneGroupId) this._markLaneGroupCompleted(doneGroupId);
            delete nextLanes[botId];
            this._clearBotLaneRunEntries(botId, doneGroupId);
            this._clearBotLaneRunEntries(botId, null);
            return { activeLanesByBot: nextLanes, syncRunning: true };
          }
          nextLanes[botId] = { ...existing, lanes: updated };
          return { activeLanesByBot: nextLanes, syncRunning: false };
        }

        return null;
      }

      setReplyTarget(botId, target) {
        if (!botId) return;
        this.setState((prev) => {
          const next = { ...(prev.replyTargetByBot ?? {}) };
          const messageId = String(target?.messageId ?? '').trim();
          if (messageId && prev.chatMessagesByBot?.[botId]?.some(m => m.id === messageId && ['selection', 'profile_note'].includes(m.metadata?.source))) return prev;
          if (!target || !messageId) {
            if (!(botId in next)) return prev;
            delete next[botId];
          } else {
            next[botId] = {
              messageId,
              quote: sliceUtf16Safe(String(target.quote ?? ''), REPLY_QUOTE_MAX_UNITS),
              role: String(target.role ?? '').trim() || 'assistant',
              isSelection: Boolean(target.isSelection),
            };
          }
          return { ...prev, replyTargetByBot: next };
        });
      }

      clearReplyTarget(botId) {
        if (!botId) return;
        this.setState((prev) => {
          if (!prev.replyTargetByBot || !(botId in prev.replyTargetByBot)) return prev;
          const next = { ...prev.replyTargetByBot };
          delete next[botId];
          return { ...prev, replyTargetByBot: next };
        });
      }

      setBotDraft(botId, draft) {
        if (!botId) return;
        const text = String(draft?.text ?? '');
        const attachments = Array.isArray(draft?.attachments) ? draft.attachments : [];
        this.setState((prev) => {
          const next = { ...(prev.draftByBot ?? {}) };
          if (!text && attachments.length === 0) {
            if (!(botId in next)) return prev;
            delete next[botId];
          } else {
            next[botId] = { text, attachments };
          }
          return { ...prev, draftByBot: next };
        });
      }

      clearBotDraft(botId) {
        if (!botId) return;
        this.setState((prev) => {
          if (!prev.draftByBot || !(botId in prev.draftByBot)) return prev;
          const next = { ...prev.draftByBot };
          delete next[botId];
          return { ...prev, draftByBot: next };
        });
      }

      pinMessage(botId, messageId) {
        if (!isSafePrefId(botId) || !isSafePrefId(messageId)) return false;
        const cleanBotId = botId.trim();
        const cleanMsgId = messageId.trim();
        const existingMsg = (this.state.chatMessagesByBot?.[cleanBotId] ?? []).find(m => m?.id === cleanMsgId);
        if (existingMsg?.optimistic || ['selection', 'profile_note'].includes(existingMsg?.metadata?.source)) return false;
        if (this.state.pinnedMessageIdByBot?.[cleanBotId] === cleanMsgId) return true;
        let nextPinned = null;
        this.setState((prev) => {
          const cur = prev.pinnedMessageIdByBot ?? {};
          if (cur[cleanBotId] === cleanMsgId) return prev;
          nextPinned = { ...cur, [cleanBotId]: cleanMsgId };
          return { ...prev, pinnedMessageIdByBot: nextPinned };
        });
        if (nextPinned) writeStoredPinnedMessages(nextPinned);
        return Boolean(nextPinned);
      }

      unpinMessage(botId) {
        if (!isSafePrefId(botId)) return false;
        const cleanBotId = botId.trim();
        if (!this.state.pinnedMessageIdByBot || !Object.hasOwn(this.state.pinnedMessageIdByBot, cleanBotId)) {
          return false;
        }
        let nextPinned = null;
        this.setState((prev) => {
          const cur = prev.pinnedMessageIdByBot ?? {};
          if (!Object.hasOwn(cur, cleanBotId)) return prev;
          nextPinned = { ...cur };
          delete nextPinned[cleanBotId];
          return { ...prev, pinnedMessageIdByBot: nextPinned };
        });
        if (nextPinned) writeStoredPinnedMessages(nextPinned);
        return Boolean(nextPinned);
      }

      togglePinMessage(botId, messageId) {
        if (!isSafePrefId(botId) || !isSafePrefId(messageId)) return false;
        const cleanBotId = botId.trim();
        const cleanMsgId = messageId.trim();
        if (this.state.pinnedMessageIdByBot?.[cleanBotId] === cleanMsgId) {
          this.unpinMessage(cleanBotId);
          return false;
        }
        return this.pinMessage(cleanBotId, cleanMsgId);
      }

      hasActiveLanes(botId) {
        if (!botId) return false;
        const group = this.state.activeLanesByBot?.[botId];
        const lanes = group?.lanes;
        if (!Array.isArray(lanes)) return false;
        return group.synthesizing || (group.status === 'running' && lanes.length > 0) || lanes.some(l => this._isActiveLaneStatus(l?.status));
      }

      // -----------------------------------------------------------------------
      // Real-Time Remote Stream Frame Dispatcher (`localProactiveBots/follow`)
      // -----------------------------------------------------------------------

      applyFrame(frame) {
        if (!frame || this.disposed) return;
        const type = normalizeFrameType(frame.type);
        const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};

        if (type === 'baseline') {
          for (const bid of [...this._activeRunsByBot.keys()]) {
            this._clearBotActiveRuns(bid, { preservePending: true, markCompleted: false });
          }
          this.setState((prev) => {
            const bots = Array.isArray(payload.bots) ? sortBotsPrimeFirst(payload.bots) : prev.bots;
            const globalPaused = typeof payload.globalPaused === 'boolean' ? payload.globalPaused : prev.globalPaused;
            const pausedBots = Array.isArray(payload.pausedBots) ? payload.pausedBots : prev.pausedBots;
            const liveBots = bots.filter(b => b.status !== 'archived');
            const selectedBotId = liveBots.some(b => b.id === prev.selectedBotId)
              ? prev.selectedBotId
              : (liveBots.find(b => b.role === 'chief_meta')?.id ?? liveBots[0]?.id ?? null);
            let nextRunning = {};
            let nextAct = {};
            let nextActiveRuns = {};
            for (const bid of this._activeRunsByBot.keys()) {
              const snap = this._syncRunningSnapshot(
                { runningBotIds: nextRunning, botActivityByBot: nextAct, activeRunsByBot: nextActiveRuns },
                bid,
              );
              nextRunning = snap.runningBotIds;
              nextAct = snap.botActivityByBot;
              nextActiveRuns = snap.activeRunsByBot;
            }
            return {
              ...prev,
              loading: false,
              loaded: prev.loaded || Array.isArray(payload.bots),
              streamConnected: true,
              bots,
              selectedBotId,
              globalPaused,
              pausedBots,
              runningBotIds: nextRunning,
              botActivityByBot: nextAct,
              activeRunsByBot: nextActiveRuns,
              activeLanesByBot: {},
              approvals: Array.isArray(payload.approvals) ? payload.approvals : prev.approvals,
              missions: Array.isArray(payload.missions) ? dotsMergeMissions(prev.missions, payload.missions) : prev.missions,
              deliveries: Array.isArray(payload.deliveries) ? payload.deliveries : prev.deliveries,
              settings: dotsMergeSettings(prev.settings, payload.settings),
            };
          });
          return;
        }

        if (type === 'dictation.ready') {
          void this.loadDictationStatus();
          return;
        }

        if (type === 'vault.updated') {
          void this.loadVaultSites();
          return;
        }

        if (type === 'onboarding.completed') {
          const bot = payload.bot ?? payload.manifest ?? null;
          this.setState((prev) => {
            const bots = bot?.id ? sortBotsPrimeFirst(upsertById(prev.bots, bot)) : prev.bots;
            return {
              ...prev,
              loaded: true,
              bots,
              selectedBotId: bot?.id ?? prev.selectedBotId,
              settings: { ...prev.settings, ...(payload.settings ?? {}), onboardingCompleted: true },
            };
          });
          return;
        }

        if (type === 'onboarding.reset') {
          this.generation++;
          this.surfaceDrafts.clear();
          this._activeRunsByBot.clear();
          this._pendingOptimisticByBot.clear();
          this._completedRunIds.clear();
          this._completedLaneGroupIds.clear();
          this._reconciledOptToRealId.clear();
          this._adoptedPendingRunIds.clear();
          this._botCancelEpochs.clear();
          this._globalCancelEpoch += 1;
          this.setState(prev => ({
            ...prev,
            loaded: true,
            bots: [],
            botDetailsById: {},
            chatMessagesByBot: {},
            chatHistoryLoadedByBot: {},
            pinnedMessageIdByBot: {},
            deliveries: [],
            missions: [],
            selectedBotId: null,
            activeView: 'bot',
            dotsSettingsSection: null,
            dotsTodayFocus: null,
            runningBotIds: {},
            botActivityByBot: {},
            activeRunsByBot: {},
            activeLanesByBot: {},
            replyTargetByBot: {},
            draftByBot: {},
            settings: { ...prev.settings, onboardingCompleted: false },
          }));
          writeStoredPinnedMessages({});
          return;
        }

        if (type === 'settings.updated') {
          if (payload.settings?.revision < this.state.settings?.revision) return;
          if (payload.settings) {
            const s = payload.settings;
            this.setState(prev => ({
              ...prev,
              settings: {
                ...prev.settings,
                ...s,
                ambientTheme: s.uiTheme ?? s.ambientTheme ?? prev.settings.ambientTheme,
                fontSizePreset: String(s.chatFontSize ?? s.fontSizePreset ?? prev.settings.fontSizePreset ?? 'auto'),
                defaultBrevity: s.responseBrevity ?? s.defaultBrevity ?? prev.settings.defaultBrevity,
                defaultTone: s.responseTone ?? s.defaultTone ?? prev.settings.defaultTone,
              },
            }));
          }
          return;
        }

        if (type === 'bot.lanes' || type === 'lanes.updated' || type === 'lane.status' || type === 'research.lanes') {
          const grpObj = payload.group && typeof payload.group === 'object' ? payload.group : payload;
          const botId = grpObj.botId || payload.botId || null;
          if (!botId) return;
          const groupId = grpObj.groupId || payload.groupId || payload.runId || null;
          this.setState((prev) => {
            const patch = this._applyLaneGroupUpdate(prev, botId, grpObj, {
              groupId,
              activeFlag: payload.active,
              rawLanesOverride: Array.isArray(grpObj.lanes) ? grpObj.lanes : (Array.isArray(payload.lanes) ? payload.lanes : null),
              singleLane: (payload.laneId || payload.id) ? payload : null,
            });
            if (!patch) return prev;
            return {
              ...prev,
              activeLanesByBot: patch.activeLanesByBot,
              ...(patch.syncRunning ? this._syncRunningSnapshot(prev, botId) : {}),
            };
          });
          return;
        }

        // Fleet / Bot updates
        if (type === 'bot.created' || type === 'bot.updated') {
          const bot = payload.bot ?? payload.manifest ?? payload;
          if (bot?.id) {
            if (bot.revision < this.state.botDetailsById[bot.id]?.manifest?.revision) return;
            this.setState(prev => ({
              ...prev,
              bots: sortBotsPrimeFirst(upsertById(prev.bots, bot)),
              botDetailsById: prev.botDetailsById[bot.id]
                ? { ...prev.botDetailsById, [bot.id]: { ...prev.botDetailsById[bot.id], manifest: { ...prev.botDetailsById[bot.id].manifest, ...bot } } }
                : prev.botDetailsById,
            }));
          }
          return;
        }
        if (type === 'bot.archived' || type === 'bot.deleted') {
          const botId = payload.botId ?? payload.id;
          if (botId) {
            this.surfaceDrafts.clear(botId);
            this._bumpBotCancelEpoch(botId);
            this._clearBotActiveRuns(botId, { preservePending: false, markCompleted: true });
            this._pendingOptimisticByBot.delete(botId);
            this.setState((prev) => {
              const remaining = prev.bots.filter(b => b.id !== botId && b.status !== 'archived');
              const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
              if (nextLanes[botId]?.groupId) this._markLaneGroupCompleted(nextLanes[botId].groupId);
              delete nextLanes[botId];
              const nextReplyTargets = { ...(prev.replyTargetByBot ?? {}) };
              delete nextReplyTargets[botId];
              const nextDrafts = { ...(prev.draftByBot ?? {}) };
              delete nextDrafts[botId];
              const nextHistoryLoaded = { ...(prev.chatHistoryLoadedByBot ?? {}) };
              delete nextHistoryLoaded[botId];
              let nextPinned = prev.pinnedMessageIdByBot ?? {};
              if (Object.hasOwn(nextPinned, botId)) {
                nextPinned = { ...nextPinned };
                delete nextPinned[botId];
                writeStoredPinnedMessages(nextPinned);
              }
              return {
                ...prev,
                bots: prev.bots.filter(b => b.id !== botId),
                selectedBotId: prev.selectedBotId === botId
                  ? (remaining.find(b => b.role === 'chief_meta')?.id ?? remaining[0]?.id ?? null)
                  : prev.selectedBotId,
                activeLanesByBot: nextLanes,
                replyTargetByBot: nextReplyTargets,
                draftByBot: nextDrafts,
                chatHistoryLoadedByBot: nextHistoryLoaded,
                pinnedMessageIdByBot: nextPinned,
                ...this._syncRunningSnapshot(prev, botId),
              };
            });
          }
          return;
        }

        // Kill Switch updates
        if (type.startsWith('kill_switch.')) {
          this.setState((prev) => {
            let globalPaused = prev.globalPaused;
            let pausedBots = [...prev.pausedBots];
            if (typeof payload.globalPaused === 'boolean') globalPaused = payload.globalPaused;
            else if (type.includes('global_paused') || type.includes('pause_all') || type.includes('triggered')) {
              if (!payload.botId) globalPaused = true;
            } else if (type.includes('global_resumed') || type.includes('resume_all')) {
              globalPaused = false;
            }
            if (Array.isArray(payload.pausedBots)) {
              pausedBots = payload.pausedBots;
            } else if (payload.botId) {
              if (type.includes('pause') || type.includes('trigger')) {
                if (!pausedBots.includes(payload.botId)) pausedBots.push(payload.botId);
              } else if (type.includes('resume')) {
                pausedBots = pausedBots.filter(id => id !== payload.botId);
              }
            }
            const clearGlobal = globalPaused && (
              !prev.globalPaused
              || payload.globalPaused === true
              || type.includes('global_paused')
              || type.includes('pause_all')
              || (type.includes('triggered') && !payload.botId)
            );
            if (clearGlobal) {
              this.surfaceDrafts.clear();
              this._globalCancelEpoch += 1;
              for (const bid of [...this._activeRunsByBot.keys()]) {
                this._clearBotActiveRuns(bid, { preservePending: false, markCompleted: true });
              }
              for (const grp of Object.values(prev.activeLanesByBot ?? {})) {
                if (grp?.groupId) this._markLaneGroupCompleted(grp.groupId);
              }
              return {
                ...prev,
                globalPaused,
                pausedBots,
                runningBotIds: {},
                botActivityByBot: {},
                activeRunsByBot: {},
                activeLanesByBot: {},
              };
            }
            const newlyPausedIds = new Set();
            if (payload.botId && (type.includes('pause') || type.includes('trigger'))) {
              newlyPausedIds.add(payload.botId);
            }
            if (Array.isArray(payload.pausedBots)) {
              for (const id of payload.pausedBots) {
                if (!prev.pausedBots.includes(id)) newlyPausedIds.add(id);
              }
            }
            if (newlyPausedIds.size > 0) {
              let nextRunning = prev.runningBotIds;
              let nextAct = prev.botActivityByBot;
              let nextActiveRuns = prev.activeRunsByBot ?? {};
              const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
              for (const bid of newlyPausedIds) {
                this._bumpBotCancelEpoch(bid);
                this._clearBotActiveRuns(bid, { preservePending: false, markCompleted: true });
                if (nextLanes[bid]?.groupId) this._markLaneGroupCompleted(nextLanes[bid].groupId);
                delete nextLanes[bid];
                const snap = this._syncRunningSnapshot(
                  { runningBotIds: nextRunning, botActivityByBot: nextAct, activeRunsByBot: nextActiveRuns },
                  bid,
                );
                nextRunning = snap.runningBotIds;
                nextAct = snap.botActivityByBot;
                nextActiveRuns = snap.activeRunsByBot;
              }
              return {
                ...prev,
                globalPaused,
                pausedBots,
                runningBotIds: nextRunning,
                botActivityByBot: nextAct,
                activeRunsByBot: nextActiveRuns,
                activeLanesByBot: nextLanes,
              };
            }
            return { ...prev, globalPaused, pausedBots };
          });
          return;
        }

        // Missions, Runs, Approvals, Deliveries, Memory, Dreamer, Cloud
        if (type.startsWith('mission.')) {
          const mission = payload.mission ?? payload;
          if (mission?.id) {
            this.setState(prev => {
              const live = prev.missions.find(m => m.id === mission.id);
              return live?.assignment && live.revision >= mission.revision
                ? prev : { ...prev, missions: upsertById(prev.missions, mission, true) };
            });
          }
          return;
        }
        if (type.startsWith('run.')) {
          const run = payload.run ?? payload;
          if (run?.id && run?.botId) {
            const isDone = type === 'run.completed' || ['completed', 'failed', 'aborted', 'no_action', 'preflight_skipped', 'budget_capped', 'awaiting_approval'].includes(run.status);
            if (isDone) {
              this._markRunCompleted(run.id);
              this._deleteActiveRunEntry(run.botId, run.id);
            }
            this.setState((prev) => {
              const cur = prev.botDetailsById[run.botId];
              const nextDetails = cur
                ? { ...prev.botDetailsById, [run.botId]: { ...cur, recentRuns: upsertById(cur.recentRuns ?? [], run, true).slice(0, 40) } }
                : prev.botDetailsById;
              if (!isDone) {
                return { ...prev, botDetailsById: nextDetails };
              }
              return {
                ...prev,
                botDetailsById: nextDetails,
                ...this._syncRunningSnapshot(prev, run.botId),
              };
            });
          }
          return;
        }
        if (type.startsWith('approval.')) {
          const approval = payload.approval ?? payload;
          if (approval?.id) {
            this.setState(prev => ({ ...prev, approvals: upsertById(prev.approvals, approval, true) }));
          }
          return;
        }
        if (type === 'chat.message') {
          const msg = payload?.botId ? payload : null;
          if (msg?.id && msg?.botId) {
            this.setState((prev) => {
              const cur = prev.chatMessagesByBot[msg.botId] ?? [];
              // Excerpt questions have no optimistic counterpart. A normal
              // draft with the same wording can be in flight independently.
              const nextList = msg.role === 'user' && msg.metadata?.source !== 'selection'
                ? this._reconcileIncomingUserMessage(cur, msg.botId, msg)
                : this._sortMessagesChrono(upsertById(cur, msg, false));
              return {
                ...prev,
                chatMessagesByBot: { ...prev.chatMessagesByBot, [msg.botId]: nextList },
              };
            });
          }
          return;
        }
        if (type === 'bot.activity') {
          const botId = payload?.botId || null;
          if (!botId) return;
          const phase = String(payload.phase ?? '').trim();
          const runId = payload.runId ? String(payload.runId) : null;
          const groupId = payload.groupId ? String(payload.groupId) : null;
          if (phase === 'idle') {
            if (runId) {
              this._markRunCompleted(runId);
              const map = this._activeRunsByBot.get(botId);
              if (map) {
                map.delete(runId);
                for (const [key, entry] of [...map.entries()]) {
                  const matchesRun = entry?.runId === runId;
                  const matchesGroup = Boolean(groupId && entry?.groupId === groupId);
                  if (matchesRun || matchesGroup) {
                    if (entry?.groupId && (matchesGroup || !this.hasActiveLanes(botId))) {
                      this._markLaneGroupCompleted(entry.groupId);
                    }
                    map.delete(key);
                  }
                }
                if (map.size === 0) this._activeRunsByBot.delete(botId);
              }
            } else if (groupId) {
              this._markLaneGroupCompleted(groupId);
              this._deleteActiveRunEntry(botId, `lane_group:${groupId}`);
              this._clearBotLaneRunEntries(botId, groupId);
            } else {
              this._clearBotActiveRuns(botId, { preservePending: true, markCompleted: false });
            }
            this.setState(prev => ({ ...prev, ...this._syncRunningSnapshot(prev, botId) }));
            return;
          }

          if (this.state.globalPaused || this.state.pausedBots.includes(botId)) return;

          if (phase === 'lanes' && groupId) {
            if (this._completedLaneGroupIds.has(groupId)) return;
            const key = `lane_group:${groupId}`;
            const map = this._ensureActiveRunMap(botId);
            // Replace parent launch run's typing entry with the lane group entry (preserving unrelated turns)
            if (runId && map.has(runId) && map.get(runId)?.phase !== 'lanes') {
              map.delete(runId);
            }
            const existing = map.get(key);
            map.set(key, {
              key,
              runId: runId ?? existing?.runId ?? null,
              groupId,
              phase: 'lanes',
              label: payload.label ?? existing?.label ?? null,
              route: payload.route ?? existing?.route ?? null,
              startedAtMs: payload.startedAtMs ?? existing?.startedAtMs ?? Date.now(),
              isPending: false,
              seq: ++this._seq,
            });
            this.setState(prev => ({ ...prev, ...this._syncRunningSnapshot(prev, botId) }));
            return;
          }

          if (runId && this._completedRunIds.has(runId)) return;
          const key = runId || 'stream_activity';
          const map = this._ensureActiveRunMap(botId);
          let existing = map.get(key);
          if (!existing && runId) {
            let oldestPendingKey = null;
            let oldestPending = null;
            for (const [k, entry] of map.entries()) {
              if (entry?.isPending) {
                if (!oldestPending || (entry.seq || 0) < (oldestPending.seq || 0)) {
                  oldestPendingKey = k;
                  oldestPending = entry;
                }
              }
            }
            if (oldestPendingKey && oldestPending) {
              map.delete(oldestPendingKey);
              this._recordPendingAdopted(oldestPendingKey, runId);
              existing = oldestPending;
            }
          }
          map.set(key, {
            key,
            runId: runId ?? existing?.runId ?? null,
            groupId: groupId ?? existing?.groupId ?? null,
            phase: phase || existing?.phase || 'typing',
            label: payload.label ?? existing?.label ?? null,
            route: payload.route ?? existing?.route ?? null,
            effort: payload.effort ?? existing?.effort ?? null,
            stage: payload.stage ?? (payload.label ? null : existing?.stage),
            toolCount: payload.toolCount ?? existing?.toolCount ?? 0,
            startedAtMs: payload.startedAtMs ?? existing?.startedAtMs ?? Date.now(),
            isPending: false,
            seq: ++this._seq,
          });
          this.setState(prev => ({ ...prev, ...this._syncRunningSnapshot(prev, botId) }));
          return;
        }
        if (type.startsWith('delivery.')) {
          const delivery = payload.delivery ?? payload.envelope ?? payload;
          if (delivery?.id) {
            this.setState(prev => ({ ...prev, deliveries: upsertById(prev.deliveries, delivery, true).slice(0, 120) }));
          }
          return;
        }
        if (type.startsWith('memory.')) {
          const record = payload.record ?? payload.entity ?? payload.edge ?? null;
          if (record?.id) {
            this.setState(prev => ({
              ...prev,
              memory: {
                ...prev.memory,
                lifeGraphHits: upsertById(prev.memory.lifeGraphHits, record, true),
              },
            }));
          } else if (type === 'memory.updated') {
            const targetBot = payload.botId || this.state.selectedBotId;
            if (targetBot) void this.queryMemory({ scope: 'bot_memory', botId: targetBot }).catch(() => {});
            void this.queryMemory({ scope: 'life_graph' }).catch(() => {});
          }
          return;
        }
        if (type.startsWith('dream.')) {
          this.setState((prev) => {
            const postcards = Array.isArray(payload.postcards)
              ? [...payload.postcards, ...prev.memory.postcards].slice(0, 24)
              : (payload.postcard ? [payload.postcard, ...prev.memory.postcards].slice(0, 24) : prev.memory.postcards);
            const snapshots = payload.snapshot
              ? upsertById(prev.memory.snapshots, payload.snapshot, true).slice(0, 20)
              : prev.memory.snapshots;
            return { ...prev, memory: { ...prev.memory, postcards, snapshots } };
          });
          return;
        }
        if (type.startsWith('cloud.')) {
          this.setState(prev => ({
            ...prev,
            cloud: {
              ...prev.cloud,
              ...payload,
              connected: payload.connected ?? prev.cloud.connected,
              bridgeOnline: payload.bridgeOnline ?? prev.cloud.bridgeOnline,
              lastSyncAt: payload.lastSyncAt ?? prev.cloud.lastSyncAt,
            },
          }));
          return;
        }

        // ---- Deep Dive State, Overlay & Autonomous Frames (`dive/*`) ----
        if (type === 'dive.state') {
          this.setState((prev) => {
            const cur = prev.dive ?? {};
            const sessionId = payload.sessionId ?? payload.id ?? null;
            const phase = payload.phase ?? 'idle';
            const nextSession = !sessionId && (phase === 'idle' || phase === 'ended')
              ? null
              : {
                  ...(cur.session ?? {}),
                  id: sessionId ?? cur.session?.id ?? null,
                  botId: payload.botId ?? cur.session?.botId ?? null,
                  phase,
                  source: payload.source ?? cur.session?.source ?? '',
                  mode: payload.mode ?? cur.session?.mode ?? 'local',
                  count: Number.isFinite(payload.count) ? payload.count : (cur.session?.count ?? 0),
                  reason: payload.reason ?? '',
                };
            return {
              ...prev,
              dive: {
                ...cur,
                ...(typeof payload.supported === 'boolean' ? { supported: payload.supported } : {}),
                session: nextSession,
              },
            };
          });
          return;
        }
        if (type === 'dive.overlay') {
          this.setState((prev) => {
            const cur = prev.dive ?? {};
            const prevOv = cur.overlay ?? {};
            const nextOverlay = {
              ...prevOv,
              ...(payload.botId !== undefined ? { botId: payload.botId } : {}),
              ...(payload.capsuleMode ? { capsuleMode: payload.capsuleMode } : {}),
              ...(payload.position !== undefined ? { position: payload.position } : {}),
              ...(typeof payload.expandedActions === 'boolean' ? { expandedActions: payload.expandedActions } : {}),
              ...(typeof payload.clickThrough === 'boolean' ? { clickThrough: payload.clickThrough } : {}),
              ...(payload.activeLayer ? { activeLayer: payload.activeLayer } : {}),
              ...(payload.paletteColor ? { paletteColor: payload.paletteColor } : {}),
              ...(Number.isFinite(payload.strokeCount) ? { strokeCount: payload.strokeCount } : {}),
              ...(Array.isArray(payload.primitives) ? { primitives: payload.primitives } : {}),
            };
            return {
              ...prev,
              dive: {
                ...cur,
                overlayOpen: cur.overlayOpen || (Array.isArray(nextOverlay.primitives) && nextOverlay.primitives.length > 0),
                overlay: nextOverlay,
              },
            };
          });
          return;
        }
        if (type === 'dive.autonomous') {
          this.setState((prev) => {
            const cur = prev.dive ?? {};
            const runId = payload.runId ?? payload.id ?? null;
            const status = payload.status ?? '';
            const nextAuto = !runId && status === 'idle'
              ? null
              : {
                  ...(cur.autonomous ?? {}),
                  runId,
                  id: runId,
                  botId: payload.botId ?? cur.autonomous?.botId ?? null,
                  mode: payload.mode ?? cur.autonomous?.mode ?? 'guide',
                  status: status || cur.autonomous?.status || 'running',
                  currentStep: Number.isFinite(payload.currentStep) ? payload.currentStep : (cur.autonomous?.currentStep ?? 0),
                  totalSteps: Number.isFinite(payload.totalSteps) ? payload.totalSteps : (cur.autonomous?.totalSteps ?? 0),
                  awaitingApprovalId: payload.awaitingApprovalId !== undefined ? payload.awaitingApprovalId : (cur.autonomous?.awaitingApprovalId ?? null),
                  targetApp: payload.targetApp ?? cur.autonomous?.targetApp ?? '',
                  reason: payload.reason ?? '',
                };
            return {
              ...prev,
              dive: {
                ...cur,
                autonomous: nextAuto,
              },
            };
          });
          return;
        }

        // ---- Live Voice Call Stream Frames (`call.*`) ----
        // Reject stale call.* frames after hangup or from an old callId!
        if (type === 'call.ended' && payload.callId && payload.callId !== this.state.call.callId) {
          // Local hangup closes the mic synchronously. A later receipt can still contain the saved transcript.
          const rec = payload.callRecord;
          if (rec?.callId === payload.callId && rec.botId) {
            this.setState(prev => ({ ...prev,
              callRecordsByBot: { ...prev.callRecordsByBot, [rec.botId]: upsertById(prev.callRecordsByBot[rec.botId] ?? [], { ...rec, id: rec.callId }, true).slice(0, 60) },
              callDetailsById: { ...prev.callDetailsById, [rec.callId]: rec } }));
            if (payload.summaryMessage?.botId === rec.botId) this.applyFrame({ type: 'chat.message', payload: payload.summaryMessage });
          }
          return;
        }
        if (type.startsWith('call.') && type !== 'call.started') {
          if (!this.state.call.active) return;
          if (payload.callId !== this.state.call.callId || (!payload.callId && type !== 'call.ended')) return;
        }

        if (type === 'call.ending') {
          // Stop the microphone before the final transcript has finished saving.
          this.applyFrame({ type: 'call.ended', payload: { callId: payload.callId } });
          return;
        }

        if (type === 'call.started') {
          // A broadcast from another window must never start this window's microphone.
          if (!this.state.call.active || !this.callAttempt || payload.requestId !== this.callAttempt || !payload.callId) return;
          if (payload.botId && payload.botId !== this.state.call.botId) return;
          if (this.state.call.callId && this.state.call.callId !== payload.callId) return;
          this._callWatch?.started(payload);
          this.setState((prev) => {
            const bot = prev.bots.find(b => b.id === payload.botId);
            return {
              ...prev,
              call: {
                ...prev.call,
                active: true,
                callId: payload.callId ?? prev.call.callId,
                botId: payload.botId ?? prev.call.botId ?? PRIME_BOT_ID,
                botName: payload.botName ?? bot?.name ?? prev.call.botName ?? 'Prime',
                botEmoji: payload.botEmoji ?? bot?.emojiOrIcon ?? prev.call.botEmoji ?? '★',
                state: normalizeCallState(payload.state, 'listening'),
                startedAtMs: prev.call.startedAtMs ?? Date.now(),
                language: payload.language ?? prev.call.language,
                actualVoice: payload.tts?.voice ?? prev.call.actualVoice,
                sttModelId: payload.sttModelId ?? payload.sttModel ?? prev.call.sttModelId,
                ttsEngineId: payload.tts?.engineId ?? payload.ttsEngineId ?? prev.call.ttsEngineId,
                ttsActualEngineId: payload.tts?.lastActual?.actualEngineId ?? payload.ttsActualEngineId ?? payload.tts?.engineId ?? payload.ttsEngineId ?? prev.call.ttsActualEngineId,
                ttsFallbackFrom: payload.tts?.lastActual?.fallbackFrom ?? payload.ttsFallbackFrom ?? null,
                ttsFallbackReason: payload.tts?.lastActual?.fallbackReason ?? payload.ttsFallbackReason ?? null,
                fastBrain: formatBrainId(payload.fastBrain, prev.call.fastBrain),
                deepBrain: formatBrainId(payload.deepBrain, prev.call.deepBrain),
                error: null,
              },
            };
          });
          return;
        }

        if (type === 'call.state') {
          const next = normalizeCallState(payload.state, this.state.call.state);
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              // Capture indicators are derived from the local gates below.
              state: next === 'hold' || next === 'muted' ? 'listening' : next,
              ttfaMs: typeof payload.ttfaMs === 'number' ? payload.ttfaMs : prev.call.ttfaMs,
              ...remoteCaptureStops(prev.call, payload),
            },
          }));
          return;
        }

        if (type === 'call.transcript.partial' || type === 'call.transcript.final') {
          const isPartial = type === 'call.transcript.partial';
          const turnId = String(payload.turnId ?? `u_${Date.now()}`);
          const text = String(payload.text ?? '').trim();
          if (!text) return;
          this.setState((prev) => {
            const list = [...prev.call.transcript];
            const idx = list.findIndex(item => item.role === 'user' && item.turnId === turnId);
            if (isPartial && idx >= 0 && !list[idx].isPartial) return prev;
            const entry = {
              id: `user-${turnId}`,
              turnId,
              role: 'user',
              text,
              isPartial,
              timestamp: new Date().toISOString(),
            };
            if (idx >= 0) list[idx] = entry;
            else list.push(entry);
            return {
              ...prev,
              call: {
                ...prev.call,
                state: isPartial ? 'prewarming' : prev.call.state,
                transcript: list.slice(-80),
              },
            };
          });
          return;
        }

        if (type === 'call.fast.delta') {
          const turnId = String(payload.turnId ?? `b_${Date.now()}`);
          const delta = String(payload.delta ?? payload.text ?? '');
          const done = payload.done === true;
          this.setState((prev) => {
            const list = [...prev.call.transcript];
            const idx = list.findIndex(item => item.role === 'bot' && item.turnId === turnId);
            if (idx >= 0) {
              const cur = list[idx];
              if (cur.interruptedTail || (!cur.isPartial && !done)) return prev;
              list[idx] = {
                ...cur,
                text: payload.fullText !== undefined ? String(payload.fullText) : `${cur.text}${delta}`,
                isPartial: !done,
              };
            } else if (delta || payload.fullText) {
              list.push({
                id: `bot-${turnId}`,
                turnId,
                role: 'bot',
                text: payload.fullText !== undefined ? String(payload.fullText) : delta,
                isPartial: !done,
                timestamp: new Date().toISOString(),
              });
            }
            return {
              ...prev,
              call: {
                ...prev.call,
                state: prev.call.onHold ? 'hold' : (done && !payload.playbackPending ? 'listening' : 'speaking'),
                ttfaMs: typeof payload.ttfaMs === 'number' ? payload.ttfaMs : prev.call.ttfaMs,
                transcript: list.slice(-80),
              },
            };
          });
          return;
        }

        if (type === 'call.tts.unavailable') {
          this.setState(prev => ({ ...prev, call: { ...prev.call, ttsUnavailable: true } }));
          return;
        }
        if (type === 'call.tts.chunk') {
          // Only the active player can tell whether a packet is playable.
          // In particular, a late packet must not resurrect an interrupted
          // speaker or change the displayed voice after a trip through chat.
          const markPlaying = () => this.setState((prev) => {
            const ttfaMs = typeof payload.ttfaMs === 'number' ? payload.ttfaMs : prev.call.ttfaMs;
            return {
              ...prev,
              call: {
                ...prev.call,
                state: 'speaking',
                ttfaMs,
                ttsUnavailable: false,
                actualVoice: payload.voice ?? null,
                mappedVoice: Boolean(payload.voiceMappedFrom),
                ttsActualEngineId: payload.engineId ?? prev.call.ttsActualEngineId,
                ttsFallbackFrom: payload.fallbackFrom ?? null,
                ttsFallbackReason: payload.fallbackReason ?? null,
              },
            };
          });
          for (const fn of [...this.ttsChunkListeners]) {
            try { fn(payload, markPlaying); } catch {}
          }
          return;
        }

        if (type === 'call.deep.status') {
          const nowMs = Date.now();
          const lanes = Array.isArray(payload.lanes)
            ? payload.lanes.map(l => ({
                ...l,
                status: l?.status ?? l?.state ?? 'running',
                startedAtMs: l?.startedAtMs ?? payload.startedAtMs ?? nowMs,
              }))
            : [];
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              deepLanes: lanes,
              state: lanes.some(l => l.status === 'running') && prev.call.state === 'listening'
                ? 'deep_running'
                : (lanes.every(l => l.status !== 'running') && prev.call.state === 'deep_running' ? 'listening' : prev.call.state),
            },
          }));
          return;
        }

        if (type === 'call.deep.card') {
          const turnId = String(payload.turnId ?? `deep_${Date.now()}`);
          const spokenAmendment = String(payload.spokenAmendment ?? '').trim();
          const visualCard = payload.visualCard ?? null;
          this.setState((prev) => {
            const item = {
              id: `amend-${turnId}-${Date.now()}`,
              turnId,
              amendmentId: payload.amendmentId ?? turnId,
              role: 'amendment',
              text: spokenAmendment,
              visualCard,
              queued: Boolean(payload.queued),
              isPartial: false,
              timestamp: new Date().toISOString(),
            };
            return {
              ...prev,
              call: {
                ...prev.call,
                deepLanes: [],
                transcript: [...prev.call.transcript, item].slice(-80),
              },
            };
          });
          for (const fn of [...this.deepCardListeners]) {
            try { fn(payload); } catch {}
          }
          return;
        }

        if (type === 'call.amendment.queued') {
          const amendment = {
            id: payload.amendmentId ?? `q_${Date.now()}`,
            turnId: payload.turnId ?? null,
            text: String(payload.spokenAmendment ?? payload.text ?? ''),
            visualCard: payload.visualCard ?? null,
          };
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              queuedAmendments: upsertById(prev.call.queuedAmendments, amendment),
            },
          }));
          return;
        }

        if (type === 'call.barge_in_ack') {
          const turnId = payload.turnId ?? null;
          const offset = typeof payload.spokenCharOffset === 'number' ? payload.spokenCharOffset : null;
          this.setState((prev) => {
            const list = [...prev.call.transcript];
            const idx = turnId
              ? list.findIndex(item => item.role === 'bot' && item.turnId === turnId)
              : list.findLastIndex(item => item.role === 'bot');
            if (idx >= 0) {
              const cur = list[idx];
              const full = String(cur.text ?? '');
              const cut = offset !== null ? Math.max(0, Math.min(full.length, offset)) : full.length;
              const spoken = payload.spokenText !== undefined ? String(payload.spokenText) : full.slice(0, cut);
              const rawUnspoken = payload.unspokenTail ?? payload.unspokenText;
              const unspoken = rawUnspoken !== undefined ? String(rawUnspoken) : full.slice(cut);
              list[idx] = {
                ...cur,
                text: spoken,
                interruptedTail: unspoken.trim() ? unspoken : (cur.interruptedTail || ''),
                isPartial: false,
              };
            }
            return {
              ...prev,
              call: {
                ...prev.call,
                state: 'listening',
                bargeInCount: prev.call.bargeInCount + 1,
                transcript: list,
              },
            };
          });
          return;
        }

        if (type === 'call.config.updated') {
          const nextEngine = payload.tts?.engineId ?? payload.ttsEngineId ?? payload.engineId ?? null;
          const nextActual = payload.tts?.lastActual?.actualEngineId ?? payload.ttsActualEngineId ?? nextEngine;
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              ttsUnavailable: payload.ttsUnavailable ?? prev.call.ttsUnavailable,
              ...(nextEngine ? {actualVoice: payload.voice ?? payload.tts?.voice, mappedVoice:false} : {}),
              ttsEngineId: nextEngine ?? prev.call.ttsEngineId,
              ttsActualEngineId: nextActual ?? prev.call.ttsActualEngineId,
              ttsFallbackFrom: nextEngine ? (payload.tts?.lastActual?.fallbackFrom ?? payload.ttsFallbackFrom ?? null) : prev.call.ttsFallbackFrom,
              ttsFallbackReason: nextEngine ? (payload.tts?.lastActual?.fallbackReason ?? payload.ttsFallbackReason ?? null) : prev.call.ttsFallbackReason,
              fastBrain: formatBrainId(payload.fastBrain, prev.call.fastBrain),
              deepBrain: formatBrainId(payload.deepBrain, prev.call.deepBrain),
              ...remoteCaptureStops(prev.call, payload),
              autoDeepEnabled: typeof payload.autoDeep === 'boolean'
                ? payload.autoDeep
                : (typeof payload.autoDeepEnabled === 'boolean' ? payload.autoDeepEnabled : prev.call.autoDeepEnabled),
            },
          }));
          return;
        }

        if (type === 'call.ended') {
          this.callAttempt = null;
          this._callWatch?.stop();
          this._inputRequests?.mute?.abort();
          this._inputRequests?.hold?.abort();
          this._inputRequests = null;
          this.releaseCallAudio?.(payload.callId);
          const rec = payload.callRecord ?? null;
          const sumMsg = payload.summaryMessage ?? null;
          this.setState((prev) => {
            const nextCallsByBot = { ...prev.callRecordsByBot };
            const nextCallDetails = { ...prev.callDetailsById };
            if (rec?.callId && rec?.botId) {
              nextCallsByBot[rec.botId] = upsertById(nextCallsByBot[rec.botId] ?? [], { ...rec, id: rec.callId }, true).slice(0, 60);
              nextCallDetails[rec.callId] = rec;
            }
            const nextChats = { ...prev.chatMessagesByBot };
            if (sumMsg?.id && sumMsg?.botId) {
              nextChats[sumMsg.botId] = upsertById(nextChats[sumMsg.botId] ?? [], sumMsg, false)
                .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
                .slice(-200);
            }
            return {
              ...prev,
              callRecordsByBot: nextCallsByBot,
              callDetailsById: nextCallDetails,
              chatMessagesByBot: nextChats,
              call: {
                ...createInitialCallState(),
                sttModelId: prev.call.sttModelId,
                ttsEngineId: prev.settings?.defaultTtsEngineId || prev.call.ttsEngineId,
                ttsActualEngineId: prev.settings?.defaultTtsEngineId || prev.call.ttsEngineId,
                fastBrain: prev.settings?.defaultFastBrain || '',
                deepBrain: prev.settings?.defaultDeepBrain || '',
                autoDeepEnabled: prev.settings?.autoDeepDefault !== undefined ? prev.settings.autoDeepDefault : prev.call.autoDeepEnabled,
                engines: prev.call.engines,
              },
            };
          });
        }
      }

      // -----------------------------------------------------------------------
      // Navigation & UI State Actions
      // -----------------------------------------------------------------------

      selectBot(botId) {
        if (!botId) return;
        writeStoredPref('dsh.dots.lastBotId', botId);
        this.setState(prev => ({
          ...prev,
          activeView: 'bot',
          selectedBotId: botId,
          ...(prev.compactStudio ? { rightPanelOpen: false } : {}),
          rightPanelMode: prev.rightPanelMode === 'call_detail' ? 'chats' : prev.rightPanelMode,
        }));
        void this.loadBotDetail(botId);
        void this.loadBotRuntime(botId);
      }

      setRightPanelOpen(open) {
        const flag = Boolean(open);
        if (!this.state.compactStudio && !this.state.selectionReviewBotId) writeStoredPref('dsh.dots.rightPanelOpen', flag);
        this.setState(prev => ({ ...prev, rightPanelOpen: flag, selectionReviewBotId: null }));
      }

      toggleRightPanel() {
        this.setRightPanelOpen(!this.state.rightPanelOpen);
      }

      setRightPanelWidth(width) {
        const clamped = Math.max(268, Math.min(560, Math.round(Number(width) || 336)));
        writeStoredPref('dsh.dots.rightPanelWidth', clamped);
        this.setState(prev => (prev.rightPanelWidth === clamped ? prev : { ...prev, rightPanelWidth: clamped }));
      }

      openBotProfile(botId = null, tab = null, { fromSelection = false } = {}) {
        const targetId = botId || this.state.selectedBotId || PRIME_BOT_ID;
        if (!fromSelection && !this.state.compactStudio) writeStoredPref('dsh.dots.rightPanelOpen', true);
        this.setState(prev => ({
          ...prev,
          selectionReviewBotId: fromSelection ? targetId : null,
          selectedBotId: targetId,
          rightPanelOpen: true,
          rightPanelMode: 'profile',
          profileTab: tab || prev.profileTab || 'activity',
        }));
        void this.loadBotDetail(targetId);
        void this.loadBotRuntime(targetId);
        void this.loadMissions(targetId);
        if ((tab || this.state.profileTab) === 'memory') {
          void this.queryMemory({ scope: 'bot_memory', botId: targetId });
        }
      }

      openChatsList() {
        if (!this.state.compactStudio) writeStoredPref('dsh.dots.rightPanelOpen', true);
        this.setState(prev => ({ ...prev, rightPanelOpen: true, rightPanelMode: 'chats', selectionReviewBotId: null, activeCallDetailId: null }));
      }

      async openCallDetail(callId) {
        if (!callId) return;
        if (!this.state.compactStudio) writeStoredPref('dsh.dots.rightPanelOpen', true);
        this.setState(prev => ({
          ...prev,
          rightPanelOpen: true,
          rightPanelMode: 'call_detail',
          activeCallDetailId: callId,
        }));
        if (!this.state.callDetailsById[callId]?.transcript) {
          try {
            const data = await this.api(`${API.CALLS}?callId=${encodeURIComponent(callId)}`);
            if (data?.call && !this.disposed) {
              this.setState(prev => ({
                ...prev,
                callDetailsById: { ...prev.callDetailsById, [callId]: data.call },
              }));
            }
          } catch {}
        }
      }

      setProfileTab(tab) {
        this.setState(prev => ({ ...prev, profileTab: tab }));
        const botId = this.state.selectedBotId;
        if (tab === 'memory' && botId) {
          void this.queryMemory({ scope: 'bot_memory', botId });
        } else if (tab === 'activity' && botId) {
          void this.loadMissions(botId);
          void this.loadBotDetail(botId);
        } else if (tab === 'customize' && botId) {
          void this.loadBotRuntime(botId);
          void this.loadCallEngines();
        }
      }

      setChatFolder(folder) {
        this.setState(prev => ({ ...prev, chatFolder: folder }));
      }

      openDotsSettings(section = 'general') {
        this.setState({ dotsSettingsSection: section });
        this.setActiveView('settings');
      }

      setActiveView(view, dotsTodayFocus = null) {
        this.setState(prev => ({ ...prev, activeView: view, dotsTodayFocus, ...(prev.compactStudio ? { rightPanelOpen: false } : {}) }));
        if (view === 'approvals') void this.loadApprovals();
        if (view === 'life_graph') void this.queryMemory({ scope: 'life_graph', q: '' });
        if (view === 'cloud') void this.loadCloud();
        if (view === 'audit') {
          void this.loadAudit({});
          void this.loadRouting();
        }
      }

      setBotTab(tab) {
        this.setState(prev => ({ ...prev, botTab: tab }));
        const botId = this.state.selectedBotId;
        if (tab === 'memory' && botId) {
          void this.queryMemory({ scope: 'bot_memory', botId });
        } else if (tab === 'missions') {
          void this.loadMissions(botId);
        }
      }

      setNewBotModalOpen(open) {
        this.setState(prev => ({ ...prev, newBotModalOpen: Boolean(open) }));
        if (open && this.state.templates.length === 0) void this.loadTemplates();
      }

      // -----------------------------------------------------------------------
      // REST API Methods (Owner-Only Finite Endpoints)
      // -----------------------------------------------------------------------

      async loadAll() {
        const gen = this.generation;
        const initialMissions = this.state.missions;
        const startedEmpty = !this.state.bots.some(bot => bot.status !== 'archived');
        if (!this.state.loaded && !this.state.loading) this.setState({ loading: true });
        try {
          const [botsRes, templatesRes, approvalsRes, ksRes, missionsRes, routingRes, settingsRes, deliveriesRes] = await Promise.allSettled([
            this.api(API.BOTS),
            this.api(API.TEMPLATES),
            this.api(API.APPROVALS),
            this.api(API.KILL_SWITCH),
            this.api(API.MISSIONS),
            this.api(API.ROUTING),
            this.api(API.SETTINGS),
            this.api(API.DELIVERIES),
          ]);
          if (this.disposed || gen !== this.generation) return;

          // A failed request is not an empty account. During setup the first
          // assistant may arrive over follow before the initial empty GET.
          const receivedBots = botsRes.status === 'fulfilled' && Array.isArray(botsRes.value?.bots);
          this.setState((prev) => {
            const staleSetup = startedEmpty && prev.bots.some(bot => bot.status !== 'archived')
              && !(receivedBots && botsRes.value.bots.some(bot => bot.status !== 'archived'));
            const bots = receivedBots && !staleSetup
              ? sortBotsPrimeFirst(botsRes.value.bots)
              : prev.bots;
            const templates = templatesRes.status === 'fulfilled' && Array.isArray(templatesRes.value?.templates)
              ? templatesRes.value.templates
              : prev.templates;
            const approvals = approvalsRes.status === 'fulfilled' && Array.isArray(approvalsRes.value?.approvals)
              ? approvalsRes.value.approvals
              : prev.approvals;
            const ks = ksRes.status === 'fulfilled' ? ksRes.value : null;
            const missions = missionsRes.status === 'fulfilled' && Array.isArray(missionsRes.value?.missions)
              ? dotsMergeMissions(prev.missions, missionsRes.value.missions, null, initialMissions)
              : prev.missions;
            const deliveries = deliveriesRes.status === 'fulfilled' && Array.isArray(deliveriesRes.value?.deliveries)
              ? deliveriesRes.value.deliveries
              : prev.deliveries;
            const routing = routingRes.status === 'fulfilled' && routingRes.value
              ? {
                  responsiveness: routingRes.value.responsiveness ?? prev.routing.responsiveness,
                  matrix: routingRes.value.matrix ?? prev.routing.matrix,
                  dailyCashUsd: routingRes.value.dailyCashUsd ?? prev.routing.dailyCashUsd,
                  routes: Array.isArray(routingRes.value.routes) ? routingRes.value.routes : prev.routing.routes,
                }
              : prev.routing;
            const settings = !staleSetup && settingsRes.status === 'fulfilled' && settingsRes.value?.settings
              ? dotsMergeSettings(prev.settings, settingsRes.value.settings)
              : prev.settings;

            const liveBots = bots.filter(b => b.status !== 'archived');
            const selectedBotId = liveBots.some(b => b.id === prev.selectedBotId)
              ? prev.selectedBotId
              : (liveBots.find(b => b.role === 'chief_meta')?.id ?? liveBots[0]?.id ?? null);

            let nextPinned = prev.pinnedMessageIdByBot ?? {};
            if (receivedBots && !staleSetup) {
              const liveBotIds = new Set(liveBots.map(b => b.id));
              let pruned = false;
              const filtered = {};
              for (const [bid, mid] of Object.entries(nextPinned)) {
                if (liveBotIds.has(bid)) filtered[bid] = mid;
                else pruned = true;
              }
              if (pruned) {
                nextPinned = filtered;
                writeStoredPinnedMessages(nextPinned);
              }
            }

            return {
              ...prev,
              loading: false,
              loaded: prev.loaded || receivedBots,
              bots,
              templates,
              approvals,
              missions,
              deliveries,
              routing,
              settings,
              selectedBotId,
              pinnedMessageIdByBot: nextPinned,
              globalPaused: typeof ks?.globalPaused === 'boolean' ? ks.globalPaused : prev.globalPaused,
              pausedBots: Array.isArray(ks?.pausedBots) ? ks.pausedBots : prev.pausedBots,
              call: {
                ...prev.call,
                ttsEngineId: settings.defaultTtsEngineId ?? prev.call.ttsEngineId,
                fastBrain: settings.defaultFastBrain ?? prev.call.fastBrain,
                deepBrain: settings.defaultDeepBrain ?? prev.call.deepBrain,
                autoDeepEnabled: settings.autoDeepDefault !== undefined ? settings.autoDeepDefault : prev.call.autoDeepEnabled,
              },
            };
          });

          const sel = this.state.selectedBotId;
          if (sel) {
            void this.loadBotDetail(sel);
            void this.loadBotRuntime(sel).catch(() => {});
          }
          void this.loadCloud().catch(() => {});
          void this.loadCallEngines().catch(() => {});
          void this.loadVaultSites().catch(() => {});
          void this.loadDictationStatus().then((st) => {
            if (!this.disposed && !st?.available && typeof setTimeout === 'function') {
              for (const delay of [800, 2500]) {
                const tid = setTimeout(() => {
                  const idx = this._dictationRetryTimers.indexOf(tid);
                  if (idx >= 0) this._dictationRetryTimers.splice(idx, 1);
                  if (!this.disposed && !this.state.dictation?.hostAvailable) {
                    void this.loadDictationStatus().catch(() => {});
                  }
                }, delay);
                this._dictationRetryTimers.push(tid);
              }
            }
          }).catch(() => {});
          return receivedBots;
        } catch {
          if (!this.disposed && gen === this.generation) this.setState({ loading: false });
          return false;
        }
      }

      async loadBotRuntime(botId) {
        if (!botId) return null;
        try {
          const data = await this.api(`${API.RUNTIME}?botId=${encodeURIComponent(botId)}`);
          if (data?.runtime && !this.disposed) {
            this.setState(prev => ({
              ...prev,
              runtimeByBot: { ...prev.runtimeByBot, [botId]: data.runtime },
            }));
          }
          return data?.runtime ?? null;
        } catch {
          return null;
        }
      }

      async selfConfigureBot(botId, payload) {
        const data = await this.api(API.RUNTIME, {
          method: 'POST',
          body: { action: 'self_configure', botId, ...payload },
        });
        if (data?.manifest) {
          this.setState(prev => ({
            ...prev,
            bots: sortBotsPrimeFirst(upsertById(prev.bots, data.manifest)),
            botDetailsById: {
              ...prev.botDetailsById,
              [botId]: {
                ...(prev.botDetailsById[botId] ?? {}),
                manifest: data.manifest,
                ...(data.soul ? { soul: data.soul } : {}),
              },
            },
            ...(data.runtime ? { runtimeByBot: { ...prev.runtimeByBot, [botId]: data.runtime } } : {}),
          }));
          this.showToast(this.t('toast.saved'), 'success');
        }
        return data;
      }

      async launchSelfRepair(botId, issueSummary, endCallOnComplete = false) {
        const data = await this.api(API.RUNTIME, {
          method: 'POST',
          body: { action: 'self_repair', botId, issueSummary, endCallOnComplete },
        });
        this.showToast(this.t('panel.selfRepairLaunched'), 'success');
        void this.loadMissions(botId);
        return data;
      }

      async loadBotDetail(botId) {
        if (!botId) return null;
        try {
          const data = await this.api(`${API.BOTS}?botId=${encodeURIComponent(botId)}`);
          if (!data || this.disposed) return null;
          this.setState((prev) => {
            if (data.manifest?.revision < prev.botDetailsById[botId]?.manifest?.revision) return prev;
            const incomingMsgs = Array.isArray(data.chatMessages) ? data.chatMessages : null;
            let mergedMsgs = prev.chatMessagesByBot[botId];
            if (incomingMsgs) {
              const prevList = prev.chatMessagesByBot[botId] ?? [];
              const prevRealMsgs = prevList.filter(m => !m?.optimistic);
              const prevRealIds = new Set(prevRealMsgs.map(m => m?.id).filter(Boolean));
              const baseMsgs = incomingMsgs.reduce((acc, m) => {
                if (!m?.id) return acc;
                const idx = acc.findIndex(x => x?.id === m.id);
                if (idx >= 0) {
                  const next = [...acc];
                  next[idx] = this._mergeMessagePreservingReply(next[idx], m);
                  return next;
                }
                return [...acc, m];
              }, [...prevRealMsgs]);

              const pendingMap = this._pendingOptimisticByBot.get(botId);
              const consumedIncomingIds = new Set();
              const stillPending = [];
              if (pendingMap && pendingMap.size > 0) {
                const incomingUsers = incomingMsgs.filter(m => m?.role === 'user' && m?.id && m.metadata?.source !== 'selection');
                const findMatch = (m, optMeta, optReplyKey, optAttCount, strict) => incomingUsers.find((inc) => {
                  if (consumedIncomingIds.has(inc.id)) return false;
                  const incRunId = inc.runId || inc.metadata?.runId || null;
                  if (optMeta?.runId && incRunId && optMeta.runId === incRunId) return true;
                  if (prevRealIds.has(inc.id)) return false;
                  if (String(inc.text ?? '') !== String(m.text ?? '')) return false;
                  const incReplyKey = this._replyToMatchKey(inc?.metadata?.replyTo ?? inc?.replyTo);
                  const incAttCount = Array.isArray(inc.attachments) ? inc.attachments.length : 0;
                  if (strict) {
                    return optReplyKey === incReplyKey && optAttCount === incAttCount;
                  }
                  if (incReplyKey && optReplyKey !== incReplyKey) return false;
                  if (optAttCount !== incAttCount && incAttCount !== 0) return false;
                  return true;
                });
                const unmatched = [];
                for (const m of prevList) {
                  if (!(m?.optimistic === true && pendingMap.has(m.id))) continue;
                  const optMeta = pendingMap.get(m.id);
                  const optReplyKey = optMeta?.replyToKey ?? this._replyToMatchKey(m?.metadata?.replyTo ?? m?.replyTo);
                  const optAttCount = optMeta?.attachmentsCount ?? (Array.isArray(m?.attachments) ? m.attachments.length : 0);
                  const strictMatch = findMatch(m, optMeta, optReplyKey, optAttCount, true);
                  if (strictMatch) {
                    consumedIncomingIds.add(strictMatch.id);
                    pendingMap.delete(m.id);
                    this._recordOptReconciled(m.id, strictMatch.id);
                    const bIdx = baseMsgs.findIndex(x => x?.id === strictMatch.id);
                    if (bIdx >= 0 && !baseMsgs[bIdx]?.metadata?.replyTo && m?.metadata?.replyTo) {
                      baseMsgs[bIdx] = this._mergeMessagePreservingReply({ metadata: m.metadata }, baseMsgs[bIdx]);
                    }
                  } else {
                    unmatched.push({ m, optMeta, optReplyKey, optAttCount });
                  }
                }
                for (const { m, optMeta, optReplyKey, optAttCount } of unmatched) {
                  const looseMatch = findMatch(m, optMeta, optReplyKey, optAttCount, false);
                  if (looseMatch) {
                    consumedIncomingIds.add(looseMatch.id);
                    pendingMap.delete(m.id);
                    this._recordOptReconciled(m.id, looseMatch.id);
                    const bIdx = baseMsgs.findIndex(x => x?.id === looseMatch.id);
                    if (bIdx >= 0 && !baseMsgs[bIdx]?.metadata?.replyTo && m?.metadata?.replyTo) {
                      baseMsgs[bIdx] = this._mergeMessagePreservingReply({ metadata: m.metadata }, baseMsgs[bIdx]);
                    }
                  } else if (optMeta?.settled) {
                    // Evict already-settled optimistic entries not persisted by server (e.g. attachment-only or failed persist)
                    pendingMap.delete(m.id);
                  } else {
                    stillPending.push(m);
                  }
                }
                if (pendingMap.size === 0) this._pendingOptimisticByBot.delete(botId);
              }
              mergedMsgs = this._sortMessagesChrono([...baseMsgs, ...stillPending]);
            }
            const incomingCalls = Array.isArray(data.callRecords) ? data.callRecords : null;
            const nextCallDetails = { ...prev.callDetailsById };
            if (incomingCalls) {
              for (const c of incomingCalls) {
                if (c?.callId) nextCallDetails[c.callId] = c;
              }
            }
            return {
              ...prev,
              bots: data.manifest
                ? prev.bots.map(b => (b.id === botId
                    ? {
                        ...b,
                        emojiOrIcon: data.manifest.emojiOrIcon ?? b.emojiOrIcon,
                        avatarSeed: data.manifest.avatarSeed ?? b.avatarSeed,
                        avatarStyle: data.manifest.avatarStyle ?? b.avatarStyle,
                        accentColor: data.manifest.accentColor ?? b.accentColor,
                        description: data.manifest.description ?? b.description,
                        voiceConfig: data.manifest.voiceConfig ?? b.voiceConfig,
                        chatConfig: data.manifest.chatConfig ?? b.chatConfig,
                        brevity: data.manifest.brevity ?? b.brevity,
                        tone: data.manifest.tone ?? b.tone,
                      }
                    : b))
                : prev.bots,
              ...(mergedMsgs ? {
                chatMessagesByBot: { ...prev.chatMessagesByBot, [botId]: mergedMsgs },
                chatHistoryLoadedByBot: { ...(prev.chatHistoryLoadedByBot ?? {}), [botId]: true },
              } : {}),
              ...(incomingCalls ? { callRecordsByBot: { ...prev.callRecordsByBot, [botId]: incomingCalls }, callDetailsById: nextCallDetails } : {}),
              botDetailsById: {
                ...prev.botDetailsById,
                [botId]: {
                  manifest: data.manifest,
                  soul: data.soul ?? null,
                  triggers: Array.isArray(data.triggers) ? data.triggers : [],
                  recentRuns: Array.isArray(data.recentRuns) ? data.recentRuns : [],
                },
              },
            };
          });
          return data;
        } catch {
          return null;
        }
      }

      async loadTemplates() {
        const data = await this.api(API.TEMPLATES);
        if (data?.templates) this.setState(prev => ({ ...prev, templates: data.templates }));
        return data?.templates ?? [];
      }

      async createBot(payload) {
        const data = await this.api(API.BOTS, { method: 'POST', body: { action: 'create', ...payload } });
        if (data?.manifest) {
          this.setState(prev => ({
            ...prev,
            bots: sortBotsPrimeFirst(upsertById(prev.bots, data.manifest)),
            selectedBotId: data.manifest.id,
            activeView: 'bot',
            newBotModalOpen: false,
            ...(prev.compactStudio ? { rightPanelOpen: false } : {}),
            approvals: data.pendingApproval ? upsertById(prev.approvals, data.pendingApproval, true) : prev.approvals,
          }));
          void this.loadBotDetail(data.manifest.id);
          this.showToast(tpl(this.t('toast.created'), { name: data.manifest.name }), 'success');
        }
        return data;
      }

      async createFromTemplate(templateId, overrides = {}) {
        const data = await this.api(API.TEMPLATES, { method: 'POST', body: { templateId, overrides } });
        if (data?.manifest) {
          this.setState(prev => ({
            ...prev,
            bots: sortBotsPrimeFirst(upsertById(prev.bots, data.manifest)),
            selectedBotId: data.manifest.id,
            activeView: 'bot',
            newBotModalOpen: false,
            ...(prev.compactStudio ? { rightPanelOpen: false } : {}),
          }));
          void this.loadBotDetail(data.manifest.id);
          this.showToast(tpl(this.t('toast.created'), { name: data.manifest.name }), 'success');
        }
        return data;
      }

      async updateBot(botId, patch, expectedRevision) {
        const data = await this.api(API.BOTS, {
          method: 'POST',
          body: { action: 'update', botId, expectedRevision, patch },
        });
        if (data?.requiresApproval && data?.approval) {
          this.setState(prev => ({ ...prev, approvals: upsertById(prev.approvals, data.approval, true) }));
          this.showToast(tpl(this.t('toast.approvalQueued'), { tier: data.approval.riskTier || 'L3' }), 'info');
          return data;
        }
        if (data?.manifest) {
          this.setState(prev => ({
            ...prev,
            bots: sortBotsPrimeFirst(upsertById(prev.bots, data.manifest)),
            botDetailsById: {
              ...prev.botDetailsById,
              [botId]: {
                ...(prev.botDetailsById[botId] ?? {}),
                manifest: data.manifest,
                soul: data.soul ?? prev.botDetailsById[botId]?.soul ?? null,
                triggers: data.triggers ?? prev.botDetailsById[botId]?.triggers ?? [],
              },
            },
          }));
          this.showToast(this.t('toast.saved'), 'success');
        }
        return data;
      }

      async cloneBot(sourceBotId, newName) {
        const data = await this.api(API.BOTS, { method: 'POST', body: { action: 'clone', sourceBotId, newName } });
        if (data?.manifest) {
          this.setState(prev => ({
            ...prev,
            bots: sortBotsPrimeFirst(upsertById(prev.bots, data.manifest)),
            selectedBotId: data.manifest.id,
            activeView: 'bot',
          }));
          void this.loadBotDetail(data.manifest.id);
          this.showToast(tpl(this.t('toast.cloned'), { name: data.manifest.name }), 'success');
        }
        return data;
      }

      async archiveBot(botId, mode = 'archive') {
        const data = await this.api(API.BOTS, { method: 'POST', body: { action: mode, botId } });
        if (data?.requiresApproval && data?.approval) {
          this.setState(prev => ({ ...prev, approvals: upsertById(prev.approvals, data.approval, true) }));
          this.showToast(tpl(this.t('toast.approvalQueued'), { tier: 'L4' }), 'info');
          return data;
        }
        if (data?.archived) {
          this.surfaceDrafts.clear(botId);
          const name = this.state.bots.find(b => b.id === botId)?.name || botId;
          this._bumpBotCancelEpoch(botId);
          this._clearBotActiveRuns(botId, { preservePending: false, markCompleted: true });
          this._pendingOptimisticByBot.delete(botId);
          this.setState((prev) => {
            const remaining = prev.bots.filter(b => b.id !== botId && b.status !== 'archived');
            const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
            if (nextLanes[botId]?.groupId) this._markLaneGroupCompleted(nextLanes[botId].groupId);
            delete nextLanes[botId];
            const nextReplyTargets = { ...(prev.replyTargetByBot ?? {}) };
            delete nextReplyTargets[botId];
            const nextDrafts = { ...(prev.draftByBot ?? {}) };
            delete nextDrafts[botId];
            const nextHistoryLoaded = { ...(prev.chatHistoryLoadedByBot ?? {}) };
            delete nextHistoryLoaded[botId];
            let nextPinned = prev.pinnedMessageIdByBot ?? {};
            if (Object.hasOwn(nextPinned, botId)) {
              nextPinned = { ...nextPinned };
              delete nextPinned[botId];
              writeStoredPinnedMessages(nextPinned);
            }
            return {
              ...prev,
              bots: prev.bots.filter(b => b.id !== botId),
              selectedBotId: prev.selectedBotId === botId
                ? (remaining.find(b => b.role === 'chief_meta')?.id ?? remaining[0]?.id ?? null)
                : prev.selectedBotId,
              activeLanesByBot: nextLanes,
              replyTargetByBot: nextReplyTargets,
              draftByBot: nextDrafts,
              chatHistoryLoadedByBot: nextHistoryLoaded,
              pinnedMessageIdByBot: nextPinned,
              ...this._syncRunningSnapshot(prev, botId),
            };
          });
          this.showToast(tpl(this.t('toast.archived'), { name }), 'success');
        }
        return data;
      }

      async grantScope(botId, grantKind, spec, reason) {
        const data = await this.api(API.BOTS, {
          method: 'POST',
          body: { action: 'grant_scope', botId, grantKind, spec, reason },
        });
        if (data?.approval) {
          this.setState(prev => ({ ...prev, approvals: upsertById(prev.approvals, data.approval, true) }));
          this.showToast(tpl(this.t('toast.approvalQueued'), { tier: data.riskTier || 'L3' }), 'info');
        }
        return data;
      }

      async loadDictationStatus() {
        const browserFallback = typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
        try {
          const data = await this.api(API.DICTATION_STATUS);
          if (data && !this.disposed) {
            this.setState(prev => ({
              ...prev,
              dictation: {
                available: Boolean(data.available || browserFallback),
                hostAvailable: Boolean(data.available),
                provider: data.available ? data.provider : (browserFallback ? 'browser' : 'none'),
                providerId: data.providerId ?? null,
                providerLabel: data.providerLabel ?? null,
                modelId: data.modelId ?? null,
                language: data.language ?? 'auto',
                browserFallback,
              },
            }));
          }
          return data;
        } catch {
          // A transient probe failure must not switch a known host to the
          // browser or take away the owner's retry button.
          if (!this.disposed && !this.state.dictation?.hostAvailable) {
            this.setState(prev => ({
              ...prev,
              dictation: {
                ...prev.dictation,
                available: browserFallback,
                hostAvailable: false,
                provider: browserFallback ? 'browser' : 'none',
                providerId: null,
                providerLabel: null,
                modelId: null,
                browserFallback,
              },
            }));
          }
          return null;
        }
      }

      async transcribeDictation({ audioBase64, language, expectedProvider, expectedProviderId, previousText } = {}) {
        return this.api(API.DICTATION_TRANSCRIBE, {
          method: 'POST',
          body: {
            audioBase64, language, expectedProvider, expectedProviderId,
            ...(expectedProvider === 'localVoice' && previousText ? { previousText } : {}),
          },
        });
      }

      async abortBotRun(botId) {
        const map = this._activeRunsByBot.get(botId);
        const activeEntries = map ? [...map.values()] : [];
        const realRunIds = [...new Set(activeEntries.map(e => e?.runId).filter(id => typeof id === 'string' && id))];
        const lanesActive = this.hasActiveLanes(botId);
        const activeGroupId = this.state.activeLanesByBot?.[botId]?.groupId || null;

        let runIdToAbort = undefined;
        if (!lanesActive && activeEntries.length <= 1) {
          if (realRunIds.length === 1) {
            runIdToAbort = realRunIds[0];
          } else if (realRunIds.length === 0 && typeof this.state.runningBotIds[botId] === 'string') {
            runIdToAbort = this.state.runningBotIds[botId];
          }
        }

        this._bumpBotCancelEpoch(botId);
        this._clearBotActiveRuns(botId, { preservePending: false, markCompleted: true });
        if (activeGroupId) this._markLaneGroupCompleted(activeGroupId);
        this.setState((prev) => {
          const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
          delete nextLanes[botId];
          return {
            ...prev,
            activeLanesByBot: nextLanes,
            ...this._syncRunningSnapshot(prev, botId),
          };
        });

        try {
          await this.api(API.BOTS, {
            method: 'POST',
            body: { action: 'abort_run', botId, ...(runIdToAbort ? { runId: runIdToAbort } : {}) },
          });
        } catch {
          this.showToast(dotsText(this.t, 'Could not confirm cancellation. Check activity.', 'Не удалось подтвердить остановку. Проверьте активность.'), 'error');
          void this.loadBotDetail(botId);
        }
      }

      async submitSurface({ botId, messageId, surfaceId, answers }) {
        const generation = this._globalCancelEpoch;
        const data = await this.api('/api/proactive-bots/surfaces', {
          method: 'POST', body: { action: 'submit', botId, messageId, surfaceId, answers },
        });
        if (!data?.userMessage?.id || data.userMessage.botId !== botId) throw new Error('Invalid form receipt');
        if (this.disposed || generation !== this._globalCancelEpoch) return;
        this.setState(prev => {
          const messages = prev.chatMessagesByBot[botId] ?? [];
          if (!messages.some(m => m.id === messageId && m.botId === botId)) return prev;
          let next = upsertById(messages, data.userMessage, false);
          if (data.chatMessage?.id && data.chatMessage.botId === botId) next = upsertById(next, data.chatMessage, false);
          return { ...prev, chatMessagesByBot: { ...prev.chatMessagesByBot, [botId]: this._sortMessagesChrono(next) } };
        });
        if (data.replay) void this.loadBotDetail(botId);
        if (data.interrupted) this.showToast(dotsText(this.t, 'Answer saved. The bot could not finish its reply.', 'Ответ сохранён. Бот не смог закончить сообщение.'), 'error');
      }

      async triggerBot(botId, { promptOverride = null, dryRun = false, attachments = [], replyTo = null, contextSource = null, shareId = null } = {}) {
        const userText = promptOverride ? String(promptOverride).trim() : '';
        const cleanAtts = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
        const wireReplyTo = normalizeReplyToPayload(replyTo);
        if (wireReplyTo && this.state.chatMessagesByBot?.[botId]?.some(m =>
            m.id === wireReplyTo.messageId && ['selection', 'profile_note'].includes(m.metadata?.source))) {
          throw new Error(dotsText(this.t, 'This message cannot be quoted.', 'Это сообщение нельзя цитировать.'));
        }
        const optimisticReplyTo = wireReplyTo
          ? {
              messageId: wireReplyTo.messageId,
              quote: wireReplyTo.quote,
              role: String(replyTo?.role ?? 'assistant').trim() || 'assistant',
            }
          : null;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const optId = `msg_u_${nowMs}_${++this._seq}_${Math.random().toString(36).slice(2, 6)}`;
        const pendingKey = `pending_${nowMs}_${++this._seq}`;
        const startCancelEpoch = this._getBotCancelEpoch(botId);
        const typingLabel = dotsText(this.t, 'Typing…', 'Печатает…');
        // A reviewed excerpt is a one-use request. Only the server knows
        // whether it may be shown in chat. Do not copy it into pending state.
        const hasContent = Boolean(userText || cleanAtts.length > 0);
        const hasOptimisticUserMsg = hasContent && contextSource !== 'deepdive';
        const useAsyncTwoBeat = Boolean(this.state.streamConnected && hasContent && !dryRun);

        if (hasOptimisticUserMsg) {
          this._ensurePendingOptMap(botId).set(optId, {
            optId,
            botId,
            runId: null,
            text: userText,
            replyToKey: this._replyToMatchKey(optimisticReplyTo),
            attachmentsCount: cleanAtts.length,
            createdAt: nowIso,
          });
        }
        this._ensureActiveRunMap(botId).set(pendingKey, {
          key: pendingKey,
          runId: null,
          groupId: null,
          phase: 'typing',
          label: typingLabel,
          route: null,
          startedAtMs: nowMs,
          isPending: true,
          seq: ++this._seq,
        });

        this.setState((prev) => {
          const nextChats = hasOptimisticUserMsg
            ? {
                ...prev.chatMessagesByBot,
                [botId]: [
                  ...(prev.chatMessagesByBot[botId] ?? []),
                  {
                    id: optId,
                    role: 'user',
                    botId,
                    text: userText,
                    attachments: cleanAtts,
                    dryRun,
                    optimistic: true,
                    ...(optimisticReplyTo ? { metadata: { replyTo: optimisticReplyTo } } : {}),
                    createdAt: nowIso,
                  },
                ].slice(-200),
              }
            : prev.chatMessagesByBot;
          return {
            ...prev,
            chatMessagesByBot: nextChats,
            ...this._syncRunningSnapshot(prev, botId),
          };
        });

        try {
          const data = await this.api(API.BOTS, {
            method: 'POST',
            body: {
              action: 'trigger',
              botId,
              promptOverride: userText || undefined,
              ...(contextSource === 'deepdive' ? { contextSource, shareId } : {}),
              ...(cleanAtts.length > 0 ? { attachments: cleanAtts.map(({ id }) => ({ id })) } : {}),
              ...(wireReplyTo ? { replyTo: wireReplyTo } : {}),
              dryRun,
              ...(useAsyncTwoBeat ? { async: true } : {}),
            },
          });

          if (data?.accepted) {
            const adoptedRunId = this._adoptedPendingRunIds.get(pendingKey) || null;
            this._adoptedPendingRunIds.delete(pendingKey);
            if (data.steered === true) {
              this._deleteActiveRunEntry(botId, pendingKey);
              if (data.runId) {
                this._markRunCompleted(data.runId);
                this._deleteActiveRunEntry(botId, data.runId);
              }
              this.setState((prev) => {
                let nextChats = prev.chatMessagesByBot;
                if (data.userMessage?.id) {
                  nextChats = {
                    ...nextChats,
                    [botId]: this._reconcileIncomingUserMessage(nextChats[botId] ?? [], botId, data.userMessage, optId),
                  };
                } else if (hasOptimisticUserMsg && data.runId) {
                  const entry = this._pendingOptimisticByBot.get(botId)?.get(optId);
                  if (entry) entry.runId = data.runId;
                }
                const steerReplyMsg = data.laneResult?.replyMessage ?? data.replyMessage ?? null;
                if (steerReplyMsg?.id) {
                  nextChats = {
                    ...nextChats,
                    [botId]: this._sortMessagesChrono(upsertById(nextChats[botId] ?? [], steerReplyMsg, false)),
                  };
                }
                const lanePatch = data.laneResult?.group
                  ? this._applyLaneGroupUpdate(prev, botId, data.laneResult.group, {
                      groupId: data.laneResult.group.groupId || null,
                    })
                  : null;
                return {
                  ...prev,
                  ...(nextChats !== prev.chatMessagesByBot ? { chatMessagesByBot: nextChats } : {}),
                  ...(lanePatch?.activeLanesByBot ? { activeLanesByBot: lanePatch.activeLanesByBot } : {}),
                  ...this._syncRunningSnapshot(prev, botId),
                };
              });
              return data;
            }

            const pendingStillActive = Boolean(this._activeRunsByBot.get(botId)?.has(pendingKey));
            const cancelledDuringPost = this._getBotCancelEpoch(botId) !== startCancelEpoch;
            this._deleteActiveRunEntry(botId, pendingKey);
            const canInsertRun = !cancelledDuringPost
              && Boolean(pendingStillActive || adoptedRunId === data.runId || (adoptedRunId && adoptedRunId !== data.runId));
            if (canInsertRun && data.runId && !this._completedRunIds.has(data.runId)) {
              const runMap = this._ensureActiveRunMap(botId);
              const alreadyTracked = runMap.has(data.runId)
                || [...runMap.values()].some(e => e?.runId === data.runId);
              if (!alreadyTracked) {
                runMap.set(data.runId, {
                  key: data.runId,
                  runId: data.runId,
                  groupId: null,
                  phase: 'typing',
                  label: typingLabel,
                  route: null,
                  startedAtMs: nowMs,
                  isPending: false,
                  seq: ++this._seq,
                });
              }
            }
            this.setState((prev) => {
              let nextChats = prev.chatMessagesByBot;
              if (data.userMessage?.id) {
                nextChats = {
                  ...nextChats,
                  [botId]: this._reconcileIncomingUserMessage(nextChats[botId] ?? [], botId, data.userMessage, optId),
                };
              } else if (hasOptimisticUserMsg && data.runId) {
                const entry = this._pendingOptimisticByBot.get(botId)?.get(optId);
                if (entry) entry.runId = data.runId;
              }
              return {
                ...prev,
                ...(nextChats !== prev.chatMessagesByBot ? { chatMessagesByBot: nextChats } : {}),
                ...this._syncRunningSnapshot(prev, botId),
              };
            });
            return data;
          }

          // Sync response
          this._adoptedPendingRunIds.delete(pendingKey);
          this._deleteActiveRunEntry(botId, pendingKey);
          const syncRunId = data?.run?.id || null;
          if (syncRunId) {
            this._markRunCompleted(syncRunId);
            this._deleteActiveRunEntry(botId, syncRunId);
          }
          if (hasOptimisticUserMsg && !data?.userMessage?.id) {
            const pm = this._pendingOptimisticByBot.get(botId);
            if (pm) {
              if (this._reconciledOptToRealId.has(optId)) {
                pm.delete(optId);
                if (pm.size === 0) this._pendingOptimisticByBot.delete(botId);
              } else {
                const entry = pm.get(optId);
                if (entry) {
                  entry.settled = true;
                  if (syncRunId) entry.runId = syncRunId;
                }
              }
            }
          }

          const delivery = data?.delivery ?? data?.envelope ?? null;
          const persistedChat = data?.chatMessage ?? null;
          const summary = delivery?.bodyMarkdown || data?.run?.summary || data?.summary || data?.status || '';
          this.setState((prev) => {
            const nextDeliveries = delivery?.id
              ? upsertById(prev.deliveries, delivery, true).slice(0, 120)
              : prev.deliveries;
            let nextChats = prev.chatMessagesByBot;
            if (data?.userMessage?.id) {
              nextChats = {
                ...nextChats,
                [botId]: this._reconcileIncomingUserMessage(nextChats[botId] ?? [], botId, data.userMessage, optId),
              };
            }
            if (persistedChat?.id) {
              nextChats = {
                ...nextChats,
                [botId]: this._sortMessagesChrono(upsertById(nextChats[botId] ?? [], persistedChat, false)),
              };
            } else if (!delivery?.id && summary) {
              const existingList = nextChats[botId] ?? [];
              const streamAlreadyDelivered = Boolean(
                syncRunId && existingList.some(m => m?.role === 'assistant' && (m?.runId === syncRunId || m?.metadata?.runId === syncRunId)),
              );
              if (!streamAlreadyDelivered) {
                const replyMsg = {
                  id: `msg_b_${Date.now()}_${++this._seq}`,
                  role: 'assistant',
                  botId,
                  text: String(summary),
                  dryRun,
                  ...(syncRunId ? { runId: syncRunId } : {}),
                  createdAt: new Date().toISOString(),
                };
                nextChats = {
                  ...nextChats,
                  [botId]: [...existingList, replyMsg].slice(-200),
                };
              }
            }
            return {
              ...prev,
              deliveries: nextDeliveries,
              ...(nextChats !== prev.chatMessagesByBot ? { chatMessagesByBot: nextChats } : {}),
              ...this._syncRunningSnapshot(prev, botId),
            };
          });
          void this.loadBotDetail(botId);
          return data;
        } catch (err) {
          this._adoptedPendingRunIds.delete(pendingKey);
          this._deleteActiveRunEntry(botId, pendingKey);
          const pm = this._pendingOptimisticByBot.get(botId);
          if (pm) {
            pm.delete(optId);
            if (pm.size === 0) this._pendingOptimisticByBot.delete(botId);
          }
          const alreadyReconciled = this._reconciledOptToRealId.has(optId);
          this.setState((prev) => {
            const nextChats = hasOptimisticUserMsg && !alreadyReconciled
              ? {
                  ...prev.chatMessagesByBot,
                  [botId]: (prev.chatMessagesByBot[botId] ?? []).filter(m => m.id !== optId),
                }
              : prev.chatMessagesByBot;
            return {
              ...prev,
              chatMessagesByBot: nextChats,
              ...this._syncRunningSnapshot(prev, botId),
            };
          });
          throw err;
        }
      }

      async toggleKillSwitch(action, botId = undefined, reason = 'ui_toggle') {
        const data = await this.api(API.KILL_SWITCH, {
          method: 'POST',
          body: { action, ...(botId ? { botId } : {}), reason },
        });
        this.setState((prev) => {
          let globalPaused = prev.globalPaused;
          let pausedBots = [...prev.pausedBots];
          if (action === 'pause_all') globalPaused = true;
          if (action === 'resume_all') globalPaused = false;
          if (action === 'pause_bot' && botId && !pausedBots.includes(botId)) pausedBots.push(botId);
          if (action === 'resume_bot' && botId) pausedBots = pausedBots.filter(id => id !== botId);
          const bots = prev.bots.map((b) => {
            if (botId && b.id === botId) {
              return { ...b, status: action === 'pause_bot' ? 'paused' : 'active' };
            }
            return b;
          });
          if (action === 'pause_all') {
            this.surfaceDrafts.clear();
            this._globalCancelEpoch += 1;
            for (const bid of [...this._activeRunsByBot.keys()]) {
              this._clearBotActiveRuns(bid, { preservePending: false, markCompleted: true });
            }
            for (const grp of Object.values(prev.activeLanesByBot ?? {})) {
              if (grp?.groupId) this._markLaneGroupCompleted(grp.groupId);
            }
            return {
              ...prev,
              globalPaused,
              pausedBots,
              bots,
              runningBotIds: {},
              botActivityByBot: {},
              activeRunsByBot: {},
              activeLanesByBot: {},
            };
          }
          if (action === 'pause_bot' && botId) {
            this._bumpBotCancelEpoch(botId);
            this._clearBotActiveRuns(botId, { preservePending: false, markCompleted: true });
            const nextLanes = { ...(prev.activeLanesByBot ?? {}) };
            if (nextLanes[botId]?.groupId) this._markLaneGroupCompleted(nextLanes[botId].groupId);
            delete nextLanes[botId];
            return {
              ...prev,
              globalPaused,
              pausedBots,
              bots,
              activeLanesByBot: nextLanes,
              ...this._syncRunningSnapshot(prev, botId),
            };
          }
          return { ...prev, globalPaused, pausedBots, bots };
        });
        if (action === 'pause_all') this.showToast(this.t('toast.killPaused'), 'error');
        else if (action === 'resume_all') this.showToast(this.t('toast.killResumed'), 'success');
        return data;
      }

      async loadApprovals() {
        const data = await this.api(API.APPROVALS);
        if (data?.approvals) this.setState(prev => ({ ...prev, approvals: data.approvals }));
        return data?.approvals ?? [];
      }

      async requestStepUp(approvalId) {
        const data = await this.api(API.APPROVALS, {
          method: 'POST',
          body: { action: 'request_step_up', approvalId },
        });
        return data?.stepUp ?? null;
      }

      async decideApproval(approvalId, decision, note = '', { stepUpToken = null } = {}) {
        const data = await this.api(API.APPROVALS, {
          method: 'POST',
          body: {
            approvalId,
            decision,
            note,
            ...(typeof stepUpToken === 'string' && stepUpToken ? { stepUpToken } : {}),
          },
        });
        if (data?.approval) {
          this.setState(prev => ({
            ...prev,
            approvals: upsertById(prev.approvals, data.approval),
            ...(data.bot?.id ? { bots: sortBotsPrimeFirst(upsertById(prev.bots, data.bot)) } : {}),
          }));
          if (data.approval.actionType === 'memory.own_read') {
            if (data.applied && data.bot?.id) this.applyFrame({ type: 'bot/updated', payload: { bot: data.bot } });
          } else this.showToast(tpl(this.t('toast.approvalDecided'), { decision }), 'success');
        }
        return data;
      }

      async loadMissions(botId = null) {
        const gen = this.generation;
        const initial = this.state.missions;
        const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
        const data = await this.api(`${API.MISSIONS}${qs}`);
        if (!this.disposed && gen === this.generation && Array.isArray(data?.missions)) {
          this.setState(prev => ({
            ...prev,
            missions: dotsMergeMissions(prev.missions, data.missions, botId, initial),
          }));
        }
        return data?.missions ?? [];
      }

      async manageMission(body) {
        const data = await this.api(API.MISSIONS, { method: 'POST', body });
        if (data?.mission) {
          this.setState(prev => ({ ...prev, missions: upsertById(prev.missions, data.mission, true) }));
          this.showToast(this.t('toast.saved'), 'success');
        }
        return data;
      }

      async queryMemory({ scope = 'life_graph', q = '', botId = null } = {}) {
        const own = scope === 'bot_memory' && botId;
        const read = own && Symbol();
        const before = own && this.state.memory.botRecordsByBotId[botId];
        if (own) this._memoryReads.set(botId, read);
        const params = new URLSearchParams();
        if (scope) params.set('scope', scope);
        if (q) params.set('q', q);
        if (botId) params.set('botId', botId);
        const data = await this.api(`${API.MEMORY}?${params.toString()}`);
        if (!data) return null;
        if (own) {
          if (this.disposed || this._memoryReads.get(botId) !== read) return data;
          this._memoryReads.delete(botId);
          // A slow profile load must not erase a just-saved note or undo a pin.
          if (before !== this.state.memory.botRecordsByBotId[botId]) return this.queryMemory({ scope, q, botId });
        }
        this.setState((prev) => {
          const memory = { ...prev.memory };
          if (scope === 'life_graph') {
            const rawHits = Array.isArray(data.hits) ? data.hits : (Array.isArray(data.records) ? data.records : []);
            memory.lifeGraphHits = rawHits.map(item => (item?.edge ? { ...item.edge, score: item.score } : item));
          } else if (botId) {
            if (scope === 'bot_memory') memory.remindersByBotId = {
              ...memory.remindersByBotId, [botId]: Array.isArray(data.reminders) ? data.reminders : [],
            };
            memory.botRecordsByBotId = {
              ...memory.botRecordsByBotId,
              [botId]: Array.isArray(data.records) ? data.records : [],
            };
          }
          if (Array.isArray(data.snapshots)) memory.snapshots = data.snapshots;
          if (Array.isArray(data.postcards)) memory.postcards = data.postcards;
          return { ...prev, memory };
        });
        return data;
      }

      async cancelReminder(botId, item) {
        try {
          await this.api(API.MEMORY, { method: 'POST', body: {
            action: 'cancel_reminder', botId, id: item.id, expiresAt: item.expiresAt,
          } });
        } finally {
          await this.queryMemory({ scope: 'bot_memory', botId });
        }
      }

      async confirmT2(recordId, kind = 'edge') {
        const data = await this.api(API.MEMORY, { method: 'POST', body: { action: 'confirm_t2', recordId, kind } });
        this.setState(prev => ({
          ...prev,
          memory: {
            ...prev.memory,
            lifeGraphHits: prev.memory.lifeGraphHits.map(item =>
              item.id === recordId ? { ...item, trustTier: 'T2_CONFIRMED', status: 'confirmed' } : item,
            ),
          },
        }));
        this.showToast(this.t('toast.memoryConfirmed'), 'success');
        return data;
      }

      async forgetMemory(targetId, reason = 'ui_forget', botId = null) {
        const data = await this.api(API.MEMORY, { method: 'POST', body: { action: 'forget', targetId, reason, ...(botId ? { botId } : {}) } });
        this.setState((prev) => {
          const nextBotRecords = { ...prev.memory.botRecordsByBotId };
          if (botId && Array.isArray(nextBotRecords[botId])) {
            nextBotRecords[botId] = nextBotRecords[botId].filter(item => item.id !== targetId);
          } else {
            for (const [k, arr] of Object.entries(nextBotRecords)) {
              if (Array.isArray(arr)) nextBotRecords[k] = arr.filter(item => item.id !== targetId);
            }
          }
          return {
            ...prev,
            memory: {
              ...prev.memory,
              lifeGraphHits: prev.memory.lifeGraphHits.filter(item => item.id !== targetId),
              botRecordsByBotId: nextBotRecords,
            },
          };
        });
        this.showToast(this.t('toast.memoryForgotten'), 'success');
        return data;
      }

      async addBotMemoryNote({ botId, layer = 'working_core', title = '', content = '', pinned = false, expectedRevision, expectedCreatedAt } = {}) {
        if (!botId || !String(content).trim()) return null;
        const data = await this.api(API.MEMORY, {
          method: 'POST',
          body: { action: 'add_note', botId, layer, title: String(title || '').trim(), content: String(content).trim(), pinned: Boolean(pinned),
            expectedRevision, expectedCreatedAt },
        });
        const record = data?.record;
        if (!record?.id || record.botId !== botId || record.layer !== layer || record.compartment !== 'PERSONAL_PRIVATE') {
          throw new Error(dotsText(this.t, 'Could not confirm the save. Check the notes before retrying.',
            'Не удалось подтвердить сохранение. Проверьте заметки перед повторной попыткой.'));
        }
        this.setState(prev => ({
          ...prev,
          memory: {
            ...prev.memory,
            botRecordsByBotId: {
              ...prev.memory.botRecordsByBotId,
              [botId]: upsertById(prev.memory.botRecordsByBotId[botId] ?? [], record, true),
            },
          },
        }));
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      async togglePinMemory(targetId, pinned, botId = null) {
        const data = await this.api(API.MEMORY, {
          method: 'POST',
          body: { action: 'pin', targetId, pinned: Boolean(pinned), ...(botId ? { botId } : {}) },
        });
        this.setState((prev) => {
          const nextBotRecords = { ...prev.memory.botRecordsByBotId };
          if (botId && Array.isArray(nextBotRecords[botId])) {
            nextBotRecords[botId] = nextBotRecords[botId].map(r => (r.id === targetId ? { ...r, pinned: Boolean(pinned) } : r));
          }
          return { ...prev, memory: { ...prev.memory, botRecordsByBotId: nextBotRecords } };
        });
        return data;
      }

      async clearMemoryLayer(botId, layer) {
        const data = await this.api(API.MEMORY, { method: 'POST', body: { action: 'clear_layer', botId, layer } });
        this.setState(prev => ({
          ...prev,
          memory: {
            ...prev.memory,
            botRecordsByBotId: {
              ...prev.memory.botRecordsByBotId,
              [botId]: (prev.memory.botRecordsByBotId[botId] ?? []).filter(r => r.layer !== layer),
            },
          },
        }));
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      async clearAllMemory() {
        const data = await this.api(API.MEMORY, { method: 'POST', body: { action: 'clear_all' } });
        this.setState(prev => ({
          ...prev,
          memory: { ...prev.memory, lifeGraphHits: [], botRecordsByBotId: {}, remindersByBotId: {} },
        }));
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      async addLifeGraphFact({ canonicalName, summary = '', compartment = 'INTERNAL', trustTier = 'T0_USER_EXPLICIT' } = {}) {
        const cleanName = String(canonicalName || '').trim();
        if (!cleanName) return null;
        const data = await this.api(API.MEMORY, {
          method: 'POST',
          body: { action: 'add_fact', canonicalName: cleanName, summary: String(summary || '').trim(), compartment, trustTier },
        });
        const rec = data?.record ?? data?.entity ?? {
          id: `ent_${Date.now()}`,
          kind: 'entity',
          canonicalName: cleanName,
          summary: String(summary || '').trim(),
          compartment,
          trustTier,
          status: 'confirmed',
        };
        this.setState(prev => ({
          ...prev,
          memory: { ...prev.memory, lifeGraphHits: upsertById(prev.memory.lifeGraphHits, rec, true) },
        }));
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      // -----------------------------------------------------------------------
      // First-Meet Onboarding, Auth/Secret Vault, Attachments & Multi-Lane Steering
      // -----------------------------------------------------------------------

      async completeOnboarding(payload = {}) {
        const data = await this.api(API.ONBOARDING, {
          method: 'POST',
          body: { action: 'complete', ...payload },
        });
        const bot = data?.bot ?? data?.manifest ?? null;
        if (!bot?.id) throw new Error('Missing onboarding confirmation');
        const welcomeMsg = data?.welcomeMessage ?? null;
        this.setState((prev) => {
          const bots = bot?.id ? sortBotsPrimeFirst(upsertById(prev.bots, bot)) : prev.bots;
          const nextChats = { ...prev.chatMessagesByBot };
          if (bot?.id && welcomeMsg?.id) {
            nextChats[bot.id] = upsertById(nextChats[bot.id] ?? [], welcomeMsg, false);
          }
          const s = data?.settings ?? {};
          const uiTheme = s.uiTheme ?? payload.uiTheme ?? payload.ambientTheme ?? prev.settings.uiTheme;
          const responseBrevity = s.responseBrevity ?? payload.brevity ?? prev.settings.responseBrevity;
          const responseTone = s.responseTone ?? payload.tone ?? prev.settings.responseTone;
          return {
            ...prev,
            loaded: true,
            bots,
            chatMessagesByBot: nextChats,
            selectedBotId: bot?.id ?? prev.selectedBotId,
            activeView: 'bot',
            previewAppearance: null,
            settings: {
              ...prev.settings,
              ...s,
              uiTheme,
              ambientTheme: uiTheme,
              responseBrevity,
              defaultBrevity: responseBrevity,
              responseTone,
              defaultTone: responseTone,
              onboardingCompleted: true,
            },
          };
        });
        if (bot?.id) {
          writeStoredPref('dsh.dots.lastBotId', bot.id);
          void this.loadBotDetail(bot.id);
          void this.loadBotRuntime(bot.id);
          this.showToast(tpl(this.t('toast.created'), { name: bot.name }), 'success');
        }
        return data;
      }

      async resetToOnboarding() {
        const data = await this.api(API.ONBOARDING, { method: 'POST', body: { action: 'reset' } });
        this.generation++;
        this._memoryReads.clear();
        this.surfaceDrafts.clear();
        this._activeRunsByBot.clear();
        this._pendingOptimisticByBot.clear();
        this._completedRunIds.clear();
        this._completedLaneGroupIds.clear();
        this._reconciledOptToRealId.clear();
        this._adoptedPendingRunIds.clear();
        this._botCancelEpochs.clear();
        this._globalCancelEpoch += 1;
        this.setState(prev => ({
          ...prev,
          loaded: true,
          bots: [],
          botDetailsById: {},
          chatMessagesByBot: {},
          chatHistoryLoadedByBot: {},
          pinnedMessageIdByBot: {},
          deliveries: [],
          missions: [],
          selectedBotId: null,
          activeView: 'bot',
          dotsSettingsSection: null,
          dotsTodayFocus: null,
          rightPanelMode: 'chats',
          runningBotIds: {},
          botActivityByBot: {},
          activeRunsByBot: {},
          activeLanesByBot: {},
          replyTargetByBot: {},
          draftByBot: {},
          previewAppearance: null,
          settings: { ...prev.settings, ...(data?.settings ?? {}), onboardingCompleted: false },
        }));
        writeStoredPref('dsh.dots.lastBotId', null);
        writeStoredPinnedMessages({});
        this.showToast(this.t('settings.resetOnboardingDone'), 'success');
        return data;
      }

      async loadVaultSites() {
        try {
          const data = await this.api(API.VAULT);
          const sites = Array.isArray(data?.sites) ? data.sites : (Array.isArray(data?.items) ? data.items : []);
          if (!this.disposed) {
            this.setState(prev => ({ ...prev, vaultSites: sites, vaultLoaded: true }));
          }
          return sites;
        } catch {
          if (!this.disposed) this.setState(prev => ({ ...prev, vaultLoaded: true }));
          return [];
        }
      }

      async saveVaultSiteSecret({ domain, label, loginUrl, username, password, autoLogin = true } = {}) {
        const data = await this.api(API.VAULT, {
          method: 'POST',
          body: { action: 'save_secret', domain, label, loginUrl, username, password, autoLogin },
        });
        await this.loadVaultSites().catch(() => {});
        const lr = data?.loginResult ?? null;
        if (autoLogin && lr && lr.ok === false) {
          if (lr.code === 'CAPTCHA_REQUIRED') {
            this.showToast(this.t('auth.captchaUseHitl'), 'error');
            return { ...data, authenticated: false, captchaRequired: true };
          }
          this.showToast(lr.message || this.t('auth.savedNeedsLogin'), 'error');
          return { ...data, authenticated: false };
        }
        const authenticated = Boolean(lr?.authenticated === true || (autoLogin && lr?.ok === true && lr?.authenticated !== false));
        if (authenticated) {
          this.showToast(this.t('auth.savedOk'), 'success');
        } else {
          this.showToast(this.t('auth.savedNeedsLogin'), 'info');
        }
        return { ...data, authenticated };
      }

      async launchHitlLogin({ domain, loginUrl } = {}) {
        const data = await this.api(API.VAULT, {
          method: 'POST',
          body: { action: 'hitl_login', domain, loginUrl },
        });
        this.showToast(this.t('auth.browserOpened'), 'info');
        return data;
      }

      async syncHitlSession({ domain } = {}) {
        const data = await this.api(API.VAULT, {
          method: 'POST',
          body: { action: 'sync_session', domain },
        });
        const authOk = Boolean(data?.status?.authenticated || data?.status?.ok);
        await this.loadVaultSites().catch(() => {});
        if (authOk) {
          this.showToast(this.t('toast.saved'), 'success');
        } else {
          this.showToast(this.t('auth.sessionNotDetected'), 'error');
        }
        return { ...data, authenticated: authOk };
      }

      async logoutVaultSite(domain) {
        const data = await this.api(API.VAULT, {
          method: 'POST',
          body: { action: 'logout_site', domain },
        });
        await this.loadVaultSites().catch(() => {});
        const resObj = data?.result ?? null;
        if (resObj && (resObj.ok === false || (resObj.browserCookiesCleared === false && resObj.error))) {
          this.showToast(tpl(this.t('auth.logoutIncomplete'), { msg: resObj.error || domain }), 'error');
        } else {
          this.showToast(this.t('toast.saved'), 'success');
        }
        return data;
      }

      async wipeVault() {
        const data = await this.api(API.VAULT, { method: 'POST', body: { action: 'wipe_vault' } });
        this.setState(prev => ({ ...prev, vaultSites: [] }));
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      // Serialize per conversation so simultaneous drop/paste cannot bypass the
      // count or byte budget. A late upload belongs to its original draft.
      queueAttachments(botId, fileList) {
        const files = Array.from(fileList || []).filter(Boolean);
        if (!files.length) return;
        const changeCount = delta => this.setState(prev => {
          const counts = { ...prev.uploadsByBot };
          counts[botId] = (counts[botId] || 0) + delta;
          if (counts[botId] <= 0) delete counts[botId];
          return { ...prev, uploadsByBot: counts };
        });
        changeCount(files.length);
        const isCurrent = () => !this.disposed && this.state.bots.some(b => b.id === botId && b.status !== 'archived');
        const previous = this._attachmentQueues.get(botId) || Promise.resolve();
        const queue = previous.then(async () => {
          for (const file of files) {
            try {
              if (!isCurrent()) continue;
              const staged = this.state.draftByBot[botId]?.attachments ?? [];
              const prepared = await prepareDotsAttachment(file, staged, this.t);
              if (!isCurrent()) continue;
              const attachment = await this.uploadAttachment(prepared, botId);
              if (!isCurrent()) continue;
              const draft = this.state.draftByBot[botId] ?? {};
              this.setBotDraft(botId, { ...draft, attachments: [...(draft.attachments || []), attachment] });
            } catch (error) {
              if (isCurrent()) this.showToast(tpl(this.t('composer.uploadFailed'), { msg: error.message }), 'error');
            } finally {
              changeCount(-1);
            }
          }
        });
        this._attachmentQueues.set(botId, queue);
        return queue.finally(() => {
          if (this._attachmentQueues.get(botId) === queue) this._attachmentQueues.delete(botId);
        });
      }

      async uploadAttachment(file, botId = this.state.selectedBotId) {
        if (!file) throw new Error(dotsText(this.t, 'Select a file', 'Выберите файл'));
        const targetBotId = String(botId ?? this.state.selectedBotId ?? '').trim() || undefined;
        const name = file.name || `attachment_${Date.now()}`;
        const mimeType = file.type || 'application/octet-stream';
        const size = Number(file.size) || 0;
        const dataBase64 = await new Promise((resolve, reject) => {
          if (typeof FileReader !== 'undefined') {
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result || '');
              const idx = res.indexOf(',');
              resolve(idx >= 0 ? res.slice(idx + 1) : res);
            };
            reader.onerror = () => reject(reader.error || new Error(dotsText(this.t, 'Could not read the file', 'Не удалось прочитать файл')));
            reader.readAsDataURL(file);
          } else if (typeof file.arrayBuffer === 'function') {
            file.arrayBuffer().then(buf => resolve(bytesToBase64(new Uint8Array(buf)))).catch(reject);
          } else {
            reject(new Error(dotsText(this.t, 'File reader unavailable', 'Чтение файлов недоступно')));
          }
        });
        const endpoint = targetBotId
          ? `${API.ATTACHMENTS}?botId=${encodeURIComponent(targetBotId)}`
          : API.ATTACHMENTS;
        const data = await this.api(endpoint, {
          method: 'POST',
          body: {
            ...(targetBotId ? { botId: targetBotId } : {}),
            name,
            fileName: name,
            mediaType: mimeType,
            mimeType,
            size,
            dataBase64,
          },
        });
        const rawAtt = data?.attachment ?? data;
        if (!rawAtt?.id || (rawAtt.botId && rawAtt.botId !== targetBotId)) {
          throw new Error(dotsText(this.t, 'Upload was not confirmed', 'Сервер не подтвердил загрузку'));
        }
        if (PHOTO_TYPES.includes(mimeType) && !PHOTO_TYPES.includes(attachmentType(rawAtt))) {
          throw new Error(dotsText(this.t, 'Invalid photo format', 'Не удалось распознать формат фото'));
        }
        return {
          id: rawAtt.id, botId: targetBotId, name: rawAtt.name || name,
          mediaType: attachmentType(rawAtt) || mimeType, sizeBytes: rawAtt.sizeBytes ?? size,
        };
      }

      async steerLane(botId, laneId, instruction) {
        const grp = this.state.activeLanesByBot[botId];
        const targetGroupId = grp?.groupId ?? null;
        const data = await this.api(API.LANES, {
          method: 'POST',
          body: { action: 'steer', botId, groupId: targetGroupId, laneId, instruction: String(instruction || '').trim() },
        });
        this.setState((prev) => {
          const curGrp = prev.activeLanesByBot[botId];
          if (!curGrp || (targetGroupId && curGrp.groupId !== targetGroupId)) return prev;
          return {
            ...prev,
            activeLanesByBot: {
              ...prev.activeLanesByBot,
              [botId]: {
                ...curGrp,
                lanes: curGrp.lanes.map(l => (l.id === laneId && this._isActiveLaneStatus(l?.status) ? { ...l, status: 'steered' } : l)),
              },
            },
          };
        });
        this.showToast(this.t('toast.saved'), 'success');
        return data;
      }

      async cancelLane(botId, laneId) {
        const grp = this.state.activeLanesByBot[botId];
        const targetGroupId = grp?.groupId ?? null;
        let data;
        try {
          data = await this.api(API.LANES, {
            method: 'POST',
            body: { action: 'cancel_lane', botId, groupId: targetGroupId, laneId },
          });
        } catch (err) {
          this.showToast(tpl(this.t('toast.error'), { msg: err?.message || String(err) }), 'error');
          return null;
        }
        this.setState((prev) => {
          const curGrp = prev.activeLanesByBot[botId];
          if (!curGrp || (targetGroupId && curGrp.groupId !== targetGroupId)) return prev;
          if (data?.group?.groupId === targetGroupId && Array.isArray(data.group.lanes)) {
            // The follow stream can move into synthesis while the cancellation
            // receipt for an earlier lane is still in flight.
            if (curGrp.synthesizing && data.group.status === 'running' && !data.group.synthesizing) return prev;
            const patch = this._applyLaneGroupUpdate(prev, botId, data.group);
            return patch ? { ...prev, activeLanesByBot: patch.activeLanesByBot,
              ...(patch.syncRunning ? this._syncRunningSnapshot(prev, botId) : {}) } : prev;
          }
          const remaining = curGrp.lanes.filter(l => l.id !== laneId);
          const nextMap = { ...prev.activeLanesByBot };
          const hasActive = remaining.some(l => this._isActiveLaneStatus(l?.status));
          if (remaining.length === 0 || !hasActive) {
            if (curGrp.groupId) this._markLaneGroupCompleted(curGrp.groupId);
            delete nextMap[botId];
            this._clearBotLaneRunEntries(botId, curGrp.groupId);
            this._clearBotLaneRunEntries(botId, null);
            return {
              ...prev,
              activeLanesByBot: nextMap,
              ...this._syncRunningSnapshot(prev, botId),
            };
          }
          nextMap[botId] = { ...curGrp, lanes: remaining };
          return { ...prev, activeLanesByBot: nextMap };
        });
        return data;
      }

      setInterfaceLanguage(value) {
        const interfaceLanguage = normalizeDotsLanguage(value);
        writeStoredPref(DOTS_LANGUAGE_PREF, interfaceLanguage);
        this.setState({ interfaceLanguage });
      }

      setPreviewAppearance(patch) {
        this.setState(prev => ({
          ...prev,
          previewAppearance: patch === null ? null : { ...(prev.previewAppearance ?? {}), ...patch },
        }));
      }

      setSettingsLocal(patch = {}) {
        this.setState(prev => ({ ...prev, settings: { ...prev.settings, ...patch } }));
      }

      async rollbackDreamSnapshot(snapshotId) {
        const data = await this.api(API.MEMORY, { method: 'POST', body: { action: 'rollback_snapshot', snapshotId } });
        this.showToast(this.t('toast.snapshotRolledBack'), 'success');
        return data;
      }

      async loadAudit({ botId = '', verify = true } = {}) {
        const params = new URLSearchParams();
        if (botId) params.set('botId', botId);
        params.set('verify', verify ? '1' : '0');
        const data = await this.api(`${API.AUDIT}?${params.toString()}`);
        if (data) {
          this.setState(prev => ({
            ...prev,
            audit: {
              events: Array.isArray(data.events) ? data.events : [],
              chainVerification: data.chainVerification ?? prev.audit.chainVerification,
              runExplanation: data.runExplanation ?? null,
            },
          }));
        }
        return data;
      }

      async loadRouting() {
        const data = await this.api(API.ROUTING);
        if (data) {
          this.setState(prev => ({
            ...prev,
            routing: {
              responsiveness: data.responsiveness ?? prev.routing.responsiveness,
              matrix: data.matrix ?? prev.routing.matrix,
              dailyCashUsd: typeof data.dailyCashUsd === 'number' ? data.dailyCashUsd : prev.routing.dailyCashUsd,
              routes: Array.isArray(data.routes) ? data.routes : prev.routing.routes,
            },
          }));
        }
        return data;
      }

      async switchRouting(body) {
        const data = await this.api(API.ROUTING, { method: 'POST', body });
        if (!data?.policy || data?.ok !== true) throw new Error(dotsText(this.t,
          'Model change was not confirmed. Open the list again.', 'Смена модели не подтверждена. Откройте список заново.'));
        if (body?.botId) {
          const primaryRoute = data.policy.primary ? `${data.policy.primary.provider}/${data.policy.primary.model}` : undefined;
          this.setState(prev => ({
            ...prev,
            bots: prev.bots.map(b => b.id === body.botId
              ? { ...b, modelRouting: data.policy, billingPolicy: data.policy.billingPolicy, ...(primaryRoute ? { primaryRoute } : {}) }
              : b),
            botDetailsById: prev.botDetailsById[body.botId]
              ? {
                  ...prev.botDetailsById,
                  [body.botId]: {
                    ...prev.botDetailsById[body.botId],
                    manifest: { ...prev.botDetailsById[body.botId].manifest, modelRouting: data.policy },
                  },
                }
              : prev.botDetailsById,
          }));
        }
        this.showToast(this.t('toast.routeUpdated'), 'success');
        void this.loadRouting().catch(() => {});
        return data;
      }

      async respondDelivery(envelopeId, reaction) {
        let data;
        try {
          data = await this.api(API.DELIVERIES_RESPOND, {
            method: 'POST',
            body: { envelopeId, reaction },
          });
        } catch (err) {
          const fallback = REACTION_FALLBACK_MAP[reaction];
          if (fallback && fallback !== reaction && err?.status === 400) {
            data = await this.api(API.DELIVERIES_RESPOND, {
              method: 'POST',
              body: { envelopeId, reaction: fallback },
            });
          } else {
            throw err;
          }
        }
        this.setState(prev => ({
          ...prev,
          deliveries: prev.deliveries.map(d => (d.id === envelopeId ? { ...d, userReaction: reaction } : d)),
        }));
        return data;
      }

      async saveSettings(draft, originals) {
        const base = this.state.settings;
        const generation = this.generation;
        const save = current => {
          const settings = dotsSettingsPatch(draft, base, current, originals, this.t);
          return this.api(API.SETTINGS, {
            method: 'POST', body: { settings, expectedRevision: current.revision },
          });
        };
        // Pausing the fleet and recording spend also advance the revision.
        // Refresh on a server conflict and retry once, still using CAS.
        let data;
        try {
          data = await save(base);
        } catch (error) {
          if (error.status !== 409 || error.code !== 'proactive_bots/conflict' ||
              this.disposed || generation !== this.generation) throw error;
          const fresh = await this.api(API.SETTINGS);
          if (!Number.isSafeInteger(fresh?.settings?.revision) || this.disposed || generation !== this.generation) throw error;
          this.applyFrame({ type: 'settings.updated', payload: fresh });
          data = await save(this.state.settings);
        }
        if (this.disposed || generation !== this.generation) return this.state.settings;
        const nextSettings = dotsMergeSettings(this.state.settings, data?.settings ?? draft);
        this.setState(prev => ({
          ...prev,
          settings: nextSettings,
          previewAppearance: null,
          call: {
            ...prev.call,
            ttsEngineId: nextSettings.defaultTtsEngineId ?? prev.call.ttsEngineId,
            fastBrain: nextSettings.defaultFastBrain ?? prev.call.fastBrain,
            deepBrain: nextSettings.defaultDeepBrain ?? prev.call.deepBrain,
            autoDeepEnabled: nextSettings.autoDeepDefault !== undefined ? nextSettings.autoDeepDefault : prev.call.autoDeepEnabled,
          },
        }));
        this.showToast(this.t('settings.saved'), 'success');
        return nextSettings;
      }

      async loadCloud() {
        try {
          const data = await this.api(API.CLOUD);
          if (!data || this.disposed) return null;
          this.setState(prev => ({
            ...prev,
            cloud: {
              ...prev.cloud,
              connected: Boolean(data.connected ?? data.online ?? data.health?.ok ?? false),
              transport: data.transport ?? 'offline',
              configured: Boolean(data.configured),
              endpoint: data.endpoint ?? prev.cloud.endpoint,
              nodeId: data.nodeId ?? prev.cloud.nodeId ?? null,
              bridgeOnline: Boolean(data.bridgeOnline ?? data.bridge?.online ?? false),
              bridgeCapabilities: Array.isArray(data.bridgeCapabilities ?? data.bridge?.capabilities)
                ? (data.bridgeCapabilities ?? data.bridge.capabilities)
                : prev.cloud.bridgeCapabilities,
              waitingLocalBridge: Array.isArray(data.waitingLocalBridge ?? data.waiting_local_bridge)
                ? (data.waitingLocalBridge ?? data.waiting_local_bridge)
                : prev.missions.filter(m => m.status === 'waiting_local_bridge'),
              lastSyncAt: data.lastSyncAt ?? data.sync?.lastSyncAt ?? prev.cloud.lastSyncAt,
              outboxCount: Number(data.outboxCount ?? data.sync?.outboxCount ?? 0) || 0,
            },
          }));
          return data;
        } catch {
          // Graceful fallback if the optional cloud bridge endpoint is not reachable
          this.setState(prev => ({
            ...prev,
            cloud: {
              ...prev.cloud,
              waitingLocalBridge: prev.missions.filter(m => m.status === 'waiting_local_bridge'),
            },
          }));
          return null;
        }
      }

      async syncCloudNow() {
        this.setState(prev => ({ ...prev, cloud: { ...prev.cloud, syncInFlight: true } }));
        try {
          const data = await this.api(API.CLOUD, { method: 'POST', body: { action: 'sync_now' } });
          this.setState(prev => ({
            ...prev,
            cloud: {
              ...prev.cloud,
              syncInFlight: false,
              lastSyncAt: data?.lastSyncAt ?? new Date().toISOString(),
              outboxCount: Number(data?.outboxCount ?? 0) || 0,
              connected: data?.connected ?? false,
            },
          }));
          this.showToast(this.t('cloud.syncDone'), 'success');
          return data;
        } catch (err) {
          this.setState(prev => ({ ...prev, cloud: { ...prev.cloud, syncInFlight: false } }));
          this.showToast(tpl(this.t('toast.error'), { msg: err?.message || String(err) }), 'error');
          return null;
        }
      }

      // -----------------------------------------------------------------------
      // Live Voice Call Actions (`/api/proactive-bots/call/*`)
      // -----------------------------------------------------------------------

      async loadCallEngines() {
        try {
          const data = await this.api(API.CALL_ENGINES);
          const list = Array.isArray(data?.engines) ? data.engines : (Array.isArray(data?.items) ? data.items : null);
          if (list && list.length > 0) {
            this.setState(prev => ({ ...prev, call: { ...prev.call, engines: list } }));
          }
          return list ?? this.state.call.engines;
        } catch {
          return this.state.call.engines;
        }
      }

      _watchCall(attempt) {
        const view = globalThis.window, doc = globalThis.document;
        const visibility = () => doc?.hidden ? 'hidden' : 'visible';
        const initial = visibility();
        const current = () => !this.disposed && this.callAttempt === attempt;
        let timer, pending, seq = 0;
        const schedule = () => {
          clearTimeout(timer);
          timer = setTimeout(beat, doc?.hidden ? 300_000 : 60_000);
          timer?.unref?.();
        };
        const beat = async () => {
          const callId = this.state.call.callId;
          if (!current() || !callId) return;
          schedule();
          pending?.abort();
          pending = new AbortController();
          try {
            const result = await this.api(API.CALL_CONTROL, {
              method:'POST', signal:pending.signal,
              body:{ callId, action:'client_alive', visibility:visibility(), seq:++seq },
            });
            if (!result?.ended) return;
          } catch (error) {
            // A network outage is transient. A definitive missing session
            // means the tab slept through the server's call.ending event.
            if (error?.code !== 'proactive_bots/not_found') return;
          }
          if (current()) this.applyFrame({ type:'call.ended', payload:{ callId } });
        };
        const leave = () => { if (current()) void this.endCall(); };
        view?.addEventListener?.('pagehide', leave);
        const watch = {
          initial,
          started: call => {
            // Either the event or the HTTP response can arrive first or alone.
            watch.callId = call.callId;
            if (timer != null || !call.clientLease || !current()) return;
            doc?.addEventListener?.('visibilitychange', beat);
            schedule();
            if (initial !== visibility()) queueMicrotask(beat);
          },
          stop: () => {
            clearTimeout(timer);
            pending?.abort();
            view?.removeEventListener?.('pagehide', leave);
            doc?.removeEventListener?.('visibilitychange', beat);
            this._callWatch = null;
          },
        };
        this._callWatch = watch;
        return watch;
      }

      async startCall(botId = PRIME_BOT_ID, opts = {}) {
        if (this.disposed || this.state.call.active) return null;
        const attempt = globalThis.crypto?.randomUUID?.() ?? `start_${Date.now()}_${Math.random()}`;
        this.callAttempt = attempt;
        const watch = this._watchCall(attempt);
        const bot = this.state.bots.find(b => b.id === botId);
        const botDetail = this.state.botDetailsById[botId]?.manifest ?? null;
        const botName = opts.botName ?? bot?.name ?? (botId === PRIME_BOT_ID ? 'Prime' : botId);
        const botEmoji = opts.botEmoji ?? bot?.emojiOrIcon ?? '★';
        const ttsEngineId = opts.ttsEngineId
          ?? botDetail?.voiceConfig?.ttsEngineId
          ?? bot?.voiceConfig?.ttsEngineId
          ?? this.state.call.ttsEngineId
          ?? undefined;
        const billingPolicy = botDetail?.modelRouting?.billingPolicy ?? bot?.billingPolicy ?? this.state.settings?.billingPolicy;
        const isOllamaBrain = (b) => {
          if (!b) return false;
          if (typeof b === 'string') return b.startsWith('ollama/');
          return b.provider === 'ollama';
        };
        const rawFastBrain = opts.fastBrain ?? this.state.call.fastBrain;
        const rawDeepBrain = opts.deepBrain ?? this.state.call.deepBrain;
        const fastBrain = billingPolicy === 'free_only' && !(opts.fastBrain && isOllamaBrain(opts.fastBrain))
          ? undefined
          : rawFastBrain;
        const deepBrain = billingPolicy === 'free_only' && !(opts.deepBrain && isOllamaBrain(opts.deepBrain))
          ? undefined
          : rawDeepBrain;
        const localeLang = detectLocaleLang(this.t);
        const recentMsgs = this.state.chatMessagesByBot[botId] ?? [];
        const hasRussianChat = recentMsgs.slice(-10).some(m => /[А-Яа-яЁё]/u.test(String(m?.text || '')));
        const language = opts.language ?? (localeLang === 'ru' || hasRussianChat ? 'ru' : localeLang);

        this.setState(prev => ({
          ...prev,
          call: {
            ...prev.call,
            active: true,
            minimized: false,
            botId,
            botName,
            botEmoji,
            state: 'connecting', language,
            mappedVoice:false, actualVoice:null, ttsFallbackFrom:null, ttsUnavailable:false,
            startedAtMs: Date.now(),
            ttsEngineId,
            ...(fastBrain ? { fastBrain } : {}),
            ...(deepBrain ? { deepBrain } : {}),
            transcript: [],
            deepLanes: [],
            queuedAmendments: [],
            error: null,
          },
        }));

        try {
          const data = await this.api(API.CALL_START, {
            method: 'POST',
            body: {
              botId,
              requestId: attempt,
              clientLease: watch.initial,
              ...(opts.ttsEngineId ? { ttsEngineId: opts.ttsEngineId } : {}),
              ...(fastBrain ? { fastBrain: typeof fastBrain === 'string' ? parseRouteString(fastBrain) : fastBrain } : {}),
              ...(deepBrain ? { deepBrain: typeof deepBrain === 'string' ? parseRouteString(deepBrain) : deepBrain } : {}),
              autoDeep: this.state.call.autoDeepEnabled,
              language,
            },
          });
          const callObj = data?.call ?? data;
          const callId = data?.callId ?? callObj?.callId;
          if (typeof callId !== 'string' || !callId) throw new Error(this.t('call.startFailed'));
          if (this.callAttempt !== attempt || !this.state.call.active) {
            if (watch.callId !== callId) await this._hangup(callId);
            return null;
          }
          watch.started(callObj);
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              callId,
              state: normalizeCallState(data?.state ?? callObj?.state, 'listening'),
              ttsUnavailable: Boolean(callObj?.ttsUnavailable),
              language: callObj?.language ?? prev.call.language,
              actualVoice: callObj?.tts?.voice ?? prev.call.actualVoice,
              sttModelId: callObj?.sttModelId ?? prev.call.sttModelId,
              ttsEngineId: callObj?.tts?.engineId ?? prev.call.ttsEngineId,
              ttsActualEngineId: callObj?.tts?.lastActual?.actualEngineId ?? callObj?.tts?.engineId ?? prev.call.ttsEngineId,
              fastBrain: formatBrainId(callObj?.fastBrain, prev.call.fastBrain),
              deepBrain: formatBrainId(callObj?.deepBrain, prev.call.deepBrain),
            },
          }));
          return data;
        } catch (err) {
          if (this.callAttempt !== attempt) return null;
          // The event may have arrived even though the HTTP response was lost.
          if (this.state.call.callId) return { callId: this.state.call.callId };
          this.callAttempt = null;
          watch.stop();
          this.setState(prev => ({ ...prev, call: { ...prev.call, active: false, state: 'idle',
            startedAtMs: null, callId: null, error: err.message } }));
          this.showToast(tpl(this.t('toast.error'), { msg: err.message }), 'error');
          return null;
        }
      }

      async sendCallAudioChunk({ turnId, seq, isPartial, audioBase64, text, language, pushToTalk = false } = {}) {
        const callId = this.state.call.callId;
        if (!callId) return null;
        const result = await this.api(API.CALL_AUDIO_CHUNK, {
          method: 'POST',
          body: {
            callId,
            turnId: turnId ?? `turn_${Date.now()}`,
            seq: Number(seq) || 0,
            isPartial: Boolean(isPartial),
            ...(audioBase64 ? { audioBase64 } : {}),
            ...(audioBase64 && pushToTalk ? { pushToTalk: true } : {}),
            ...(text ? { text } : {}),
            // The server tracks the spoken language from the initial call
            // and later turns. Changing the UI locale must not reset STT.
            ...(language ? { language } : {}),
          },
        });
        if (result?.ended === true && result.reason === 'voice_hangup' && this.state.call.callId === callId) {
          this.applyFrame({ type: 'call.ended', payload: { callId } });
        }
        return result;
      }

      async sendCallText(rawText) {
        const text = String(rawText ?? '').trim();
        const callId = this.state.call.callId;
        if (!text || !this.state.call.active || !callId) return null;
        const turnId = `turn_${++this.state.call.turnSeq}_${Date.now()}`;
        this.applyFrame({
          id: 0,
          type: 'call.transcript.final',
          payload: { callId: this.state.call.callId, turnId, text },
        });
        try {
          const res = await this.sendCallAudioChunk({ turnId, seq: 1, isPartial: false, text });
          if (res?.replyText && this.state.call.callId === callId) {
            this.applyFrame({
              id: 0,
              type: 'call.fast.delta',
              payload: { callId: this.state.call.callId, turnId, fullText: res.replyText, done: true },
            });
          }
          return res;
        } catch (err) {
          this.showToast(tpl(this.t('toast.error'), { msg: err?.message || String(err) }), 'error');
          return null;
        }
      }

      async _setCapture(action, extra) {
        const call = this.state.call;
        if (!call.active || !call.callId || call.voiceInChat || call.changingChannel) return null;
        const field = action === 'mute' ? 'muted' : 'onHold';
        const wire = action === 'mute' ? 'muted' : 'held';
        const key = action + 'Control';
        const prior = call[key];
        const target = Boolean(extra[wire] ?? extra[field] ??
          !(prior?.phase === 'pending' ? prior.target : call[field]));
        const seq = (prior?.seq ?? 0) + 1;
        const controller = new AbortController();
        this._inputRequests ??= {};
        this._inputRequests[action]?.abort();
        this._inputRequests[action] = controller;
        const pending = { target, seq, phase:'pending' };
        // Stay closed on both edges, including any network error or timeout.
        // The other control has its own independent gate and request.
        this.setState(prev => ({ ...prev, call:{ ...prev.call, [field]:true,
          [key]:pending, pttActive:false } }));
        const timer = setTimeout(() => controller.abort(), 10_000);
        timer?.unref?.();
        const cancelled = new Promise(resolve => {
          controller.signal.addEventListener('abort', () => resolve(null), { once:true });
        });
        const result = await Promise.race([cancelled, this.api(API.CALL_CONTROL, {
          method:'POST', signal:controller.signal,
          body:{ callId:call.callId, action, [wire]:target, inputSeq:seq },
        }).catch(() => null)]);
        clearTimeout(timer);
        if (this._inputRequests?.[action] === controller) delete this._inputRequests[action];
        if (this.state.call.callId !== call.callId || this.state.call[key] !== pending) return null;
        const confirmed = result?.ok === true && !result.stale && result[wire] === target &&
          (result.inputSeq == null || result.inputSeq === seq);
        const latest = Number.isSafeInteger(result?.inputSeq) ? Math.max(seq, result.inputSeq) : seq;
        this.setState(prev => ({ ...prev, call:{ ...prev.call,
          [field]:confirmed ? target : true,
          [key]:{ target, seq:latest, phase:confirmed ? 'confirmed' : 'failed' },
          ...(confirmed && !target && ['muted', 'hold'].includes(prev.call.state) ? { state:'listening' } : {}),
        } }));
        return confirmed ? result : null;
      }

      async sendCallControl(action, extra = {}) {
        if (action === 'mute' || action === 'hold') return this._setCapture(action, extra);
        const callId = this.state.call.callId;
        const wireExtra = { ...extra };
        // Optimistic local state update for zero-lag UX
        if (action === 'switch_voice' && (extra.engineId || extra.ttsEngineId)) {
          const engineId = extra.engineId ?? extra.ttsEngineId;
          wireExtra.engineId = engineId;
          wireExtra.ttsEngineId = engineId;

        } else if (action === 'switch_brain') {
          const nextFast = formatBrainId(extra.fastBrain, this.state.call.fastBrain);
          const nextDeep = formatBrainId(extra.deepBrain, this.state.call.deepBrain);
          if (typeof extra.fastBrain === 'string') wireExtra.fastBrain = parseRouteString(extra.fastBrain);
          if (typeof extra.deepBrain === 'string') wireExtra.deepBrain = parseRouteString(extra.deepBrain);
          this.setState(prev => ({
            ...prev,
            call: { ...prev.call, fastBrain: nextFast, deepBrain: nextDeep },
          }));
        } else if (action === 'toggle_deep_auto') {
          const autoDeepEnabled = extra.autoDeep !== undefined
            ? Boolean(extra.autoDeep)
            : (extra.enabled !== undefined ? Boolean(extra.enabled) : !this.state.call.autoDeepEnabled);
          wireExtra.autoDeep = autoDeepEnabled;
          wireExtra.enabled = autoDeepEnabled;
          this.setState(prev => ({ ...prev, call: { ...prev.call, autoDeepEnabled } }));
        } else if (action === 'barge_in') {
          this.applyFrame({ id: 0, type: 'call.barge_in_ack', payload: { callId, ...extra } });
        } else if (action === 'speak_amendment' && extra.amendmentId) {
          this.setState(prev => ({
            ...prev,
            call: {
              ...prev.call,
              queuedAmendments: prev.call.queuedAmendments.filter(a => a.id !== extra.amendmentId),
            },
          }));
        }

        this._lastCallControlError = null;
        if (!callId) return null;
        try {
          const result = await this.api(API.CALL_CONTROL, {
            method: 'POST',
            body: { callId, action, ...wireExtra },
          });
          if (action === 'switch_voice' && result && result.ok !== false && this.state.call.callId === callId) {
            if (result.persisted === false) this.showToast(this.t('call.voiceNotSaved'), 'error');
            const engineId = result.tts?.engineId ?? result.call?.tts?.engineId ?? wireExtra.engineId;
            if (engineId) this.setState(prev => ({ ...prev, call: { ...prev.call, ttsEngineId: engineId } }));
          }
          return result;
        } catch (err) {
          this._lastCallControlError = {
            action,
            callId,
            status: err?.status ?? null,
            code: err?.code || (typeof err?.message === 'string' ? err.message : '') || null,
            message: err?.message || '',
          };
          if (action === 'switch_voice' && this.state.call.callId === callId) this.showToast(this.t('call.voiceUnchanged'), 'error');
          return null;
        }
      }

      async _hangup(callId) {
        // Use the host connection even on pagehide. A host that cannot keep
        // the request alive across unload is covered by the server deadline.
        try {
          const response = await this.fetchImpl(API.CALL_CONTROL, {
            method:'POST', keepalive:true, headers:{ 'content-type':'application/json' },
            body:JSON.stringify({ callId, action:'hangup' }),
          });
          await response.body?.cancel?.();
        } catch {}
      }

      async endCall() {
        const callId = this.state.call.callId;
        this.callAttempt = null;
        const done = callId ? this._hangup(callId) : null;
        this.applyFrame({ id: 0, type: 'call.ended', payload: { callId } });
        if (done) await done;
      }

      setCallMinimized(minimized) {
        this.setState(prev => ({ ...prev, call: { ...prev.call, minimized: Boolean(minimized) } }));
      }

      setCallLevels(micLevel, botLevel) {
        if (this.disposed) return;
        const mic = Number(micLevel) || 0;
        const bot = Number(botLevel) || 0;
        if (this._callLevels.micLevel === mic && this._callLevels.botLevel === bot) return;
        this._callLevels = { micLevel: mic, botLevel: bot };
        for (const fn of [...this.callLevelListeners]) {
          try { fn(this._callLevels); } catch {}
        }
      }

      syncDiveState(data) {
        if (!data || this.disposed) return;
        this.setState((prev) => {
          const cur = prev.dive ?? {};
          return {
            ...prev,
            dive: {
              ...cur,
              ...(typeof data.supported === 'boolean' ? { supported: data.supported } : {}),
              ...(data.capabilities !== undefined ? { capabilities: data.capabilities } : {}),
              ...(Object.hasOwn(data, 'session') ? { session: data.session } : {}),
              ...(Object.hasOwn(data, 'overlay') && data.overlay ? { overlay: { ...(cur.overlay ?? {}), ...data.overlay } } : {}),
              ...(Object.hasOwn(data, 'autonomous') ? { autonomous: data.autonomous } : {}),
            },
          };
        });
      }

      setDiveOverlayOpen(open) {
        this.setState(prev => ({
          ...prev,
          dive: { ...(prev.dive ?? {}), overlayOpen: Boolean(open) },
        }));
      }

      async loadDiveState() {
        const endpoint = API.DIVE || '/api/proactive-bots/dive';
        const data = await this.api(endpoint);
        if (data && !this.disposed) this.syncDiveState(data);
        return data;
      }

      async postDive(body) {
        const endpoint = API.DIVE || '/api/proactive-bots/dive';
        const data = await this.api(endpoint, { method: 'POST', body });
        if (data && !this.disposed) this.syncDiveState(data);
        return data;
      }
    }

    function useStore(store) {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    }
