    const { createElement: h, useEffect, useState } = require('react');

    const NS = 'boost';
    const OVERLAY_POPOVER_ORDER = 56;
    const OVERLAY_TOAST_ORDER = 96;

    function createBoostClientStore(ctx) {
      let state = { active: [], recent: [], toast: null, popoverOpen: false };
      const listeners = new Set();
      let toastTimer = null;
      let stopped = false;

      const emit = () => {
        for (const fn of listeners) {
          try { fn(state); } catch {}
        }
      };

      const applyStatus = (payload) => {
        if (!payload || typeof payload !== 'object') return;
        const active = Array.isArray(payload.active) ? payload.active : state.active;
        const recent = Array.isArray(payload.recent) ? payload.recent : state.recent;
        state = { ...state, active, recent };
        emit();
      };

      const showToast = (run) => {
        if (toastTimer) clearTimeout(toastTimer);
        state = { ...state, toast: run };
        emit();
        toastTimer = setTimeout(() => {
          toastTimer = null;
          state = { ...state, toast: null };
          emit();
        }, 6000);
      };

      /* DSH_REMOTE_CLIENT */
      let followController = null;
      const startFollow = () => {
        const remote = ctx.get?.('remote:localDshBoost') ?? ctx.remote;
        if (!remote || typeof remote.follow !== 'function') return;
        followController = new AbortController();
        void (async () => {
          try {
            const stream = remote.follow(followController.signal);
            for await (const frame of stream) {
              if (stopped || followController.signal.aborted) break;
              if (frame?.type === 'baseline') {
                applyStatus(frame.payload);
              } else if (frame?.type === 'boost/progress' && frame.payload) {
                const rec = frame.payload;
                const active = state.active.filter(r => r.runId !== rec.runId);
                const recent = state.recent.filter(r => r.runId !== rec.runId);
                if (rec.status === 'running') {
                  active.unshift(rec);
                } else {
                  recent.unshift(rec);
                  showToast(rec);
                }
                state = { ...state, active, recent: recent.slice(0, 12) };
                emit();
              }
            }
          } catch {}
        })();
      };
      /* END_DSH_REMOTE_CLIENT */

      const fetchStatus = async () => {
        const conn = ctx.get?.('connection');
        if (!conn || typeof conn.fetch !== 'function') return;
        try {
          const res = await conn.fetch('/api/dsh-boost/status');
          if (!res?.ok) return;
          const json = await res.json();
          if (json?.status) applyStatus(json.status);
        } catch {}
      };

      const stopRun = async (runId) => {
        const conn = ctx.get?.('connection');
        if (!conn || typeof conn.fetch !== 'function') return;
        try {
          await conn.fetch('/api/dsh-boost/stop', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(runId ? { runId } : {}),
          });
          await fetchStatus();
        } catch {}
      };

      startFollow();
      void fetchStatus();

      return {
        getState: () => state,
        subscribe(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        dismissToast() {
          if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
          state = { ...state, toast: null };
          emit();
        },
        stopRun,
        dispose() {
          stopped = true;
          if (toastTimer) clearTimeout(toastTimer);
          followController?.abort();
          listeners.clear();
        },
      };
    }

    function useBoostStore(store) {
      const [snap, setSnap] = useState(() => store.getState());
      useEffect(() => store.subscribe(setSnap), [store]);
      return snap;
    }

    function BoostPopover({ t, store }) {
      const snap = useBoostStore(store);
      if (!snap.popoverOpen || snap.active.length === 0) return null;
      const run = snap.active[0];
      return h('div', {
        role: 'status',
        style: {
          position: 'fixed',
          bottom: '72px',
          right: '20px',
          zIndex: 40,
          padding: '10px 14px',
          borderRadius: '10px',
          background: 'var(--dsw-alias-bg-layer-2, rgba(24,24,28,0.92))',
          border: '1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.14))',
          fontSize: '12px',
          maxWidth: '320px',
        },
      },
        h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, `${t('statusRunning')} (${run.mode})`),
        h('div', { style: { opacity: 0.8, marginBottom: '6px' } }, `Phase ${run.phase} · Round ${run.round || 1}`),
        h('button', { type: 'button', onClick: () => store.stopRun(run.runId) }, t('stopAction')),
      );
    }

    function BoostToast({ t, store }) {
      const snap = useBoostStore(store);
      const toast = snap.toast;
      if (!toast) return null;
      const label = toast.status === 'verified-complete' ? t('statusDone') : t('statusFailed');
      return h('div', {
        role: 'status',
        style: {
          position: 'fixed',
          top: '18px',
          right: '20px',
          zIndex: 50,
          padding: '10px 14px',
          borderRadius: '10px',
          background: 'var(--dsw-alias-bg-layer-2, rgba(24,24,28,0.92))',
          border: '1px solid var(--dsw-alias-border-l3, rgba(255,255,255,0.14))',
          fontSize: '12px',
          maxWidth: '340px',
        },
      },
        h('div', { style: { fontWeight: 600 } }, `${label}: ${toast.status}`),
        toast.detail ? h('div', { style: { opacity: 0.78, marginTop: '4px' } }, String(toast.detail).slice(0, 120)) : null,
        h('button', { type: 'button', style: { marginTop: '6px' }, onClick: () => store.dismissToast() }, t('dismissAction')),
      );
    }
