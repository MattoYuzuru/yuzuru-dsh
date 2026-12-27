    const React = require('react');
    const h = React.createElement;
    const { Fragment, useEffect, useState } = React;

    const PKG_NAME = '@local/dsh-deep-dive';
    const NS = 'deep-dive';
    const PANEL_ID = 'deep-dive';
    const STYLE_ID = 'dsh-deep-dive-styles';

    const API = Object.freeze({
      STATUS: '/api/deep-dive/status',
      SESSION: '/api/deep-dive/session',
      COMMAND: '/api/deep-dive/command',
      OVERLAY: '/api/deep-dive/overlay',
      APPROVAL: '/api/deep-dive/approval',
      SETTINGS: '/api/deep-dive/settings',
      PERMISSIONS: '/api/deep-dive/permissions',
      MODELS: '/api/deep-dive/models',
      DISPLAYS: '/api/deep-dive/displays',
    });

    const COLORS = ['#38BDF8', '#EF4444', '#10B981', '#F59E0B', '#A855F7', '#EC4899', '#06B6D4', '#F8FAFC'];
    const LAYERS = ['spotlight_backdrop', 'below_hud', 'above_content', 'hud_top'];

    function acquireStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return () => {};
      const el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = `
        .dd-root { padding: 24px 28px; max-width: 980px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; color: var(--fg, #e2e8f0); font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, sans-serif); }
        .dd-card { background: var(--surface-2, rgba(15, 23, 42, 0.55)); border: 1px solid var(--border, rgba(148, 163, 184, 0.22)); border-radius: 14px; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }
        .dd-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .dd-between { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        .dd-title { font-size: 18px; font-weight: 700; margin: 0; }
        .dd-sub { font-size: 12.5px; opacity: 0.75; margin: 0; }
        .dd-badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: rgba(56, 189, 248, 0.14); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.35); }
        .dd-badge.is-ok { background: rgba(16, 185, 129, 0.14); color: #10b981; border-color: rgba(16, 185, 129, 0.35); }
        .dd-badge.is-warn { background: rgba(245, 158, 11, 0.16); color: #f59e0b; border-color: rgba(245, 158, 11, 0.4); }
        .dd-badge.is-err { background: rgba(239, 68, 68, 0.16); color: #ef4444; border-color: rgba(239, 68, 68, 0.4); }
        .dd-btn { appearance: none; border: 1px solid var(--border, rgba(148, 163, 184, 0.3)); background: var(--surface-3, rgba(30, 41, 59, 0.7)); color: inherit; border-radius: 9px; padding: 7px 13px; font-size: 12.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
        .dd-btn:hover:not(:disabled) { filter: brightness(1.1); }
        .dd-btn:disabled { opacity: 0.5; cursor: not-allowed; }
        .dd-btn-primary { background: linear-gradient(135deg, #0ea5e9, #3b82f6); color: #fff; border-color: transparent; }
        .dd-btn-danger { background: rgba(239, 68, 68, 0.18); color: #f87171; border-color: rgba(239, 68, 68, 0.45); }
        .dd-input, .dd-select { background: var(--surface-1, rgba(2, 6, 23, 0.55)); color: inherit; border: 1px solid var(--border, rgba(148, 163, 184, 0.28)); border-radius: 9px; padding: 8px 11px; font-size: 13px; min-width: 0; }
        .dd-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
        .dd-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; }
        .dd-swatch { width: 22px; height: 22px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; }
        .dd-swatch.is-active { border-color: #fff; box-shadow: 0 0 0 2px #38bdf8; }
        .dd-timeline { display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow: auto; }
        .dd-tl-item { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; padding: 6px 10px; border-radius: 8px; background: rgba(148, 163, 184, 0.08); }
      `;
      document.head.appendChild(el);
      return () => { el.remove(); };
    }

    class DeepDiveStore {
      constructor({ t } = {}) {
        this.t = t || (k => k);
        this.listeners = new Set();
        this.timer = null;
        this.state = {
          loaded: false,
          busy: '',
          error: '',
          capabilities: null,
          models: [],
          live: {
            status: 'stopped',
            sessionActive: false,
            mode: 'guide',
            actionSpeed: 'balanced',
            displayMode: 'primary',
            selectedDisplayId: null,
            modelRoute: 'auto',
            hotkey: 'ctrl+space',
            micActive: false,
            drawActive: false,
            clickThrough: true,
            accentColor: '#38BDF8',
            defaultLayer: 'above_content',
            exclusions: [],
            displays: [],
            permissions: { screenRecording: false, accessibility: false, microphone: false },
            memoryConnected: false,
            lastReply: '',
            lastError: '',
            pendingApproval: null,
            overlayCount: 0,
            timeline: [],
          },
        };
      }

      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      }

      emit() {
        for (const fn of this.listeners) {
          try { fn(); } catch {}
        }
      }

      setState(patch) {
        this.state = { ...this.state, ...patch };
        this.emit();
      }

      async api(path, body = undefined) {
        const res = await fetch(path, body !== undefined ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        } : { method: 'GET' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        return data;
      }

      async refresh() {
        try {
          const [st, mod] = await Promise.all([
            this.api(API.STATUS),
            this.api(API.MODELS).catch(() => ({ models: [] })),
          ]);
          this.setState({
            loaded: true,
            error: '',
            capabilities: st.capabilities ?? this.state.capabilities,
            live: st.state ?? this.state.live,
            models: Array.isArray(mod.models) ? mod.models : this.state.models,
          });
        } catch (err) {
          this.setState({ loaded: true, error: err?.message || 'connection_failed' });
        }
      }

      startPolling() {
        void this.refresh();
        if (this.timer) clearInterval(this.timer);
        this.timer = setInterval(() => {
          if (this.state.live?.sessionActive) void this.refresh();
        }, 1800);
      }

      dispose() {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
      }

      async runAction(label, fn) {
        this.setState({ busy: label, error: '' });
        try {
          const res = await fn();
          if (res?.state) this.setState({ live: res.state });
          return res;
        } catch (err) {
          this.setState({ error: err?.message || 'action_failed' });
          return null;
        } finally {
          this.setState({ busy: '' });
        }
      }
    }
