export function createClientPlugin(require, dictionaries, { VoiceCapture, toBase64, classifyCaptureError } = {}) {
  const React = require('react');
  const { createElement: h, useEffect } = React;
  const NS = 'localVoiceWhisper';
  const PACKAGE = '@local/dsh-voice-whisper';
  const MAX_OPTION_TAP_MS = 650;
  const DOUBLE_TAP_WINDOW_MS = 420;
  const isOptionKey = event => event?.key === 'Alt' || event?.code === 'AltLeft' || event?.code === 'AltRight';
  const isRightCmdKey = event => event?.code === 'MetaRight';

  const composer = createComposerClient(React, dictionaries, { VoiceCapture, toBase64, classifyCaptureError });
  const { voiceCss, markCss, composerCss, styleState, FIELD, createDictation, FieldOverlay, VoiceActivity, RecordingMark, helpers } = composer;

  let settingsModule = null;
  function getSettingsModule() {
    if (!settingsModule) {
      settingsModule = createSettingsModule(React, dictionaries, { ...helpers, styleState });
    }
    return settingsModule;
  }

  function LazySettings(props) {
    const mod = getSettingsModule();
    useEffect(() => {
      const hostDoc = typeof window !== 'undefined' && window && 'document' in window ? window.document : null;
      if (!hostDoc?.head || typeof hostDoc.createElement !== 'function' || typeof hostDoc.head.appendChild !== 'function') return;
      if (styleState.hasSettingsHeadStyle) return;
      const el = hostDoc.createElement('style');
      el.setAttribute?.('data-lv-voice-settings-style', '1');
      el.textContent = mod.settingsCss;
      hostDoc.head.appendChild(el);
      styleState.hasSettingsHeadStyle = true;
      return () => { styleState.hasSettingsHeadStyle = false; el.remove?.(); };
    }, []);
    return h(mod.Settings, props);
  }

  return {
    inject: ['slots', 'connection', 'locale', 'pluginNavigation'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries));
      const hostDoc = typeof window !== 'undefined' && window && 'document' in window ? window.document : null;
      if (hostDoc?.head && typeof hostDoc.createElement === 'function' && typeof hostDoc.head.appendChild === 'function') {
        const styleEl = hostDoc.createElement('style');
        styleEl.setAttribute?.('data-lv-voice-style', '1');
        styleEl.textContent = composerCss + voiceCss + markCss;
        hostDoc.head.appendChild(styleEl);
        styleState.hasComposerHeadStyle = true;
        ctx.effect(() => () => { styleState.hasComposerHeadStyle = false; styleEl.remove?.(); });
      }
      const captures = new Set();
      let syncListeners = () => {};
      const api = {
        id: () => globalThis.crypto.randomUUID(),
        async call(name, request = {}, signal) {
          const result = await ctx.connection.rpc.call('/api', `localVoice/${name}`, request, signal);
          if (!result.ok) {
            const error = new Error(result.error?.message ?? 'Voice operation failed');
            error.code = result.error?.code;
            throw error;
          }
          return result.value;
        },
        openSettings: () => ctx.pluginNavigation.openBundle(PACKAGE),
        capture(options) {
          const capture = new VoiceCapture(options);
          captures.add(capture);
          const dispose = capture.dispose.bind(capture);
          capture.dispose = async () => { try { await dispose(); } finally { captures.delete(capture); } };
          return capture;
        }
      };
      api.dictation = createDictation(api, { onHotkeyStateChange: () => syncListeners() });

      // Scope capture-phase global hotkey listeners so hotkey === 'off' unhooks them completely.
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        let arm = null;
        let lastOptionTapAt = 0;
        let attached = false;
        const onKeyDown = event => {
          if (event.isComposing) { arm = null; return; }
          if (event.key === 'Escape' && api.dictation.getSnapshot().sessionId === FIELD) {
            arm = null;
            event.preventDefault();
            event.stopImmediatePropagation?.();
            void api.dictation.cancel();
            return;
          }
          const hk = api.dictation.getHotkey();
          if (hk === 'off') { arm = null; return; }
          if (hk === 'alt-space' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'Space') {
            if (event.repeat) return;
            event.preventDefault?.();
            void api.dictation.toggleFromHotkey();
            return;
          }
          if (hk === 'ctrl-shift-space' && event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.code === 'Space') {
            if (event.repeat) return;
            event.preventDefault?.();
            void api.dictation.toggleFromHotkey();
            return;
          }
          if (isOptionKey(event)) {
            if (event.repeat) return;
            if (event.ctrlKey || event.metaKey || event.shiftKey) { arm = null; return; }
            arm = { kind: 'option', code: event.code, at: Date.now(), dirty: false };
            return;
          }
          if (isRightCmdKey(event)) {
            if (event.repeat) return;
            if (event.ctrlKey || event.altKey || event.shiftKey) { arm = null; return; }
            arm = { kind: 'right-cmd', code: event.code, at: Date.now(), dirty: false };
            return;
          }
          if (arm) arm.dirty = true;
        };
        const onPointerDown = () => { if (arm) arm.dirty = true; };
        const onBlur = () => { arm = null; lastOptionTapAt = 0; };
        const onKeyUp = event => {
          const hk = api.dictation.getHotkey();
          if (hk === 'off') { arm = null; return; }
          if (isOptionKey(event)) {
            const candidate = arm; arm = null;
            if (!candidate || candidate.kind !== 'option' || candidate.dirty || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const nowTs = Date.now();
            if (nowTs - candidate.at > MAX_OPTION_TAP_MS) return;
            if (hk === 'option') { void api.dictation.toggleFromHotkey(); return; }
            if (hk === 'right-option' && (candidate.code === 'AltRight' || event.code === 'AltRight')) { void api.dictation.toggleFromHotkey(); return; }
            if (hk === 'double-option') {
              if (nowTs - lastOptionTapAt <= DOUBLE_TAP_WINDOW_MS) {
                lastOptionTapAt = 0;
                void api.dictation.toggleFromHotkey();
              } else {
                lastOptionTapAt = nowTs;
              }
            }
            return;
          }
          if (isRightCmdKey(event)) {
            const candidate = arm; arm = null;
            if (!candidate || candidate.kind !== 'right-cmd' || candidate.dirty || event.isComposing || event.ctrlKey || event.altKey || event.shiftKey) return;
            if (Date.now() - candidate.at > MAX_OPTION_TAP_MS) return;
            if (hk === 'right-cmd') void api.dictation.toggleFromHotkey();
          }
        };
        const attach = () => {
          if (attached) return;
          attached = true;
          window.addEventListener('keydown', onKeyDown, true);
          window.addEventListener('keyup', onKeyUp, true);
          window.addEventListener('pointerdown', onPointerDown, true);
          window.addEventListener('blur', onBlur);
        };
        const detach = () => {
          if (!attached) return;
          attached = false;
          arm = null;
          lastOptionTapAt = 0;
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('keyup', onKeyUp, true);
          window.removeEventListener('pointerdown', onPointerDown, true);
          window.removeEventListener('blur', onBlur);
        };
        syncListeners = () => {
          const shouldListen = api.dictation.getHotkey() !== 'off' || api.dictation.getSnapshot().sessionId === FIELD;
          if (shouldListen) attach();
          else detach();
        };
        syncListeners();
        ctx.effect(() => detach);
      }

      ctx.effect(() => async () => {
        try {
          await api.dictation.dispose();
          await Promise.all([...captures].map(capture => capture.dispose()));
        } finally {
          captures.clear();
        }
      });
      const inject = () => ({ api });
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'local-voice-whisper.field', order: 95, locale: NS, inject }, FieldOverlay));
      ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({ name: 'conversation.input.activity', id: 'local-voice-whisper.activity', locale: NS, inject }, VoiceActivity));
      ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({ name: 'sidebar.session.row.trailing', id: 'local-voice-whisper.recording', order: -20, locale: NS, inject }, RecordingMark));
      for (const key of [PACKAGE, '@deepseek-ai/dsh-experimental-voice-input-bundle']) ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key, locale: NS, inject }, LazySettings));
    }
  };
}
