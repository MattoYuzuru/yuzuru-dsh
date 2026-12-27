export function createComposerClient(React, dictionaries, { VoiceCapture, toBase64, classifyCaptureError } = {}) {
  const { createElement: h, useState, useEffect, useRef } = React;
  const tx = (props, key) => props.t ? props.t(key) : (dictionaries.en[key] ?? key);
  const composerBaseCss = `
    .lv-root.lv-dictation-panel{position:fixed;inset:auto 0 32px;margin:0 auto;width:fit-content;max-width:min(460px,92vw);box-sizing:border-box;z-index:2147483646;pointer-events:auto;-webkit-app-region:no-drag;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);padding:8px 10px 8px 16px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:20px;box-shadow:0 6px 26px #0002;overflow-wrap:anywhere}
    .lv-dictation-panel .lv-wave{width:clamp(54px,16vw,112px)}
    .lv-dictation-panel .lv-rec-dot{background:var(--dsw-alias-state-error-primary,#e5484d)}
    .lv-dictation-panel .lv-field-ok{background:var(--dsw-alias-state-business-primary,#3667de);color:white;border:0;border-radius:20px;padding:6px 14px;font-weight:600;cursor:pointer}
    .lv-dictation-panel textarea{width:100%;margin-top:8px}
    .lv-root{font:inherit;color:var(--dsw-alias-label-primary,inherit);font-size:13px;min-width:0}
    .lv-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .lv-root button{display:inline-flex;align-items:center;justify-content:center;gap:5px;font:inherit;font-size:12px;font-weight:500;line-height:1.3;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:var(--dsw-radius-md,8px);padding:6px 12px;cursor:pointer;transition:background .12s ease,border-color .12s ease,opacity .12s ease}
    .lv-root button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.09))}
    .lv-root button:disabled{opacity:.48;cursor:default}
    .lv-root button.lv-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);padding:5px 8px}
    .lv-root button.lv-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
    .lv-root :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
    .lv-activity{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}
  `;
  const voiceCss = `.lv-root.lv-activity{gap:4px}.lv-root.lv-activity .lv-control{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;min-width:28px;padding:0;border:0;border-radius:50%;background:transparent;box-shadow:none;color:var(--dsw-alias-label-secondary,inherit);line-height:1}.lv-root.lv-activity .lv-control--active{width:32px;height:32px;min-width:32px}.lv-root.lv-activity .lv-control:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid,color-mix(in srgb,currentColor 8%,transparent))}.lv-root.lv-activity .lv-control:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}.lv-control svg{display:block;pointer-events:none}.lv-processing{width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary,inherit)}.lv-spinner{display:block;width:15px;height:15px;border:1.6px solid currentColor;border-right-color:transparent;border-radius:50%;animation:lv-spin .8s linear infinite}.lv-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.lv-activity .lv-notice{display:inline-flex;align-items:center;gap:2px;min-width:0;max-width:280px;font-size:.85em;line-height:1.3;opacity:.78}.lv-notice-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}@keyframes lv-spin{to{transform:rotate(360deg)}}.lv-root.lv-activity.lv-activity--live,.lv-root.lv-activity.lv-activity--busy{display:flex;flex-wrap:nowrap;width:100%;min-width:0}.lv-wave{display:block;flex:1 1 auto;width:0;min-width:48px;height:26px;margin-inline:6px 2px;color:var(--dsw-alias-label-primary,currentColor);-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 64px);mask-image:linear-gradient(90deg,transparent 0,#000 64px);animation:lv-wave-in .36s cubic-bezier(.2,.8,.2,1) both}.lv-clock{flex:none;min-width:3.4em;padding-inline:4px 8px;text-align:end;font-size:.86em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}.lv-phase-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.86em;color:var(--dsw-alias-label-secondary,inherit)}.lv-root.lv-activity .lv-control--armed{color:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 14%,transparent)}.lv-root.lv-activity .lv-elsewhere{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:0;border-radius:999px;background:color-mix(in srgb,currentColor 7%,transparent);color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:.84em;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}.lv-root.lv-activity .lv-elsewhere:hover{background:var(--dsw-alias-interactive-bg-hover-solid,color-mix(in srgb,currentColor 12%,transparent))}.lv-rec-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#4176e6);animation:lv-pulse 1.4s ease-in-out infinite}@keyframes lv-wave-in{from{opacity:0;transform:scaleX(.94)}to{opacity:1;transform:none}}@keyframes lv-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.78)}}@media(prefers-reduced-motion:reduce){.lv-spinner,.lv-wave,.lv-rec-dot{animation:none}}`;
  const markCss = `.lv-mark{display:inline-flex;align-items:center;justify-content:center;gap:1.5px;width:14px;height:12px;flex:none;vertical-align:middle;color:var(--dsw-alias-state-business-primary,#4176e6)}.lv-mark i{display:block;width:2px;height:100%;border-radius:1px;background:currentColor;transform-origin:center;animation:lv-eq 1.1s ease-in-out infinite}.lv-mark i:nth-child(2){animation-delay:-.75s}.lv-mark i:nth-child(3){animation-delay:-.35s}.lv-mark i:nth-child(4){animation-delay:-.9s}.lv-mark--busy{color:var(--dsw-alias-label-secondary,currentColor)}.lv-mark--busy i{animation-duration:1.8s}@keyframes lv-eq{0%,100%{transform:scaleY(.25)}50%{transform:scaleY(1)}}@media(prefers-reduced-motion:reduce){.lv-mark i{animation:none;transform:scaleY(.6)}}`;
  const styleState = { hasComposerHeadStyle: false, hasSettingsHeadStyle: false };
  function ComposerStyle() { return styleState.hasComposerHeadStyle ? null : h('style', null, composerBaseCss + voiceCss); }
  const errorText = error => String(error?.message ?? error ?? 'Error').slice(0, 300);
  const summarize = (detail, t) => /transport failure/i.test(detail) ? t(/HTTP 404/i.test(detail) ? 'hostUnavailable' : 'unreachable') : detail;
  function Icon() { return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('rect', { x: 8, y: 2, width: 8, height: 13, rx: 4 }), h('path', { d: 'M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8' })); }
  function ControlIcon({ kind }) {
    if (kind === 'stop') return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true }, h('rect', { x: 3, y: 3, width: 10, height: 10, rx: 3 }));
    if (kind === 'globe') return h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18' }));
    if (kind === 'edit') return h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }));
    return h('svg', { width: kind === 'close' ? 14 : 16, height: kind === 'close' ? 14 : 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      kind === 'close' ? h('path', { d: 'm6 6 12 12M18 6 6 18' }) : kind === 'check' ? h('path', { d: 'm5 12 4 4L19 6' }) : h('path', { d: 'M20 7v5h-5M4 17v-5h5M5.3 8a7 7 0 0 1 11.6-2L20 9M4 15l3.1 3a7 7 0 0 0 11.6-2' }));
  }

  // Whole-dictation limit; the Host still bounds each recognized fragment separately.
  const MAX_RECORDING_SECONDS = 2 * 60 * 60, CONFIRM_CANCEL_AFTER = 30;
  const VALID_HOTKEYS = new Set(['option', 'right-option', 'double-option', 'right-cmd', 'alt-space', 'ctrl-shift-space', 'off']);
  const formatClock = seconds => { const total = Math.max(0, Math.floor(seconds || 0)), hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), rest = total % 60; const two = value => String(value).padStart(2, '0'); return hours ? `${hours}:${two(minutes)}:${two(rest)}` : `${minutes}:${two(rest)}`; };
  const transient = error => /transport failure|busy|queue is full|timed out|timeout|ECONN|network/i.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
  const waitFor = (ms, signal) => new Promise(resolve => { if (signal.aborted) { resolve(); return; } const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }; const timer = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true }); });
  // Fields never borrow a chat's session, project, journal or insertion actions.
  const FIELD = '@field';
  const statusDelays = [160, 400, 900, 1800, 3200];
  const retryableStatus = error => {
    const message = errorText(error);
    const http = message.match(/HTTP (\d{3})/i);
    if (http) return /^(404|408|429|5\d\d)$/.test(http[1]);
    return /session is not live|choose a project directory first/i.test(message) || transient(error);
  };
  async function loadVoiceStatus(api, sessionId, signal, fresh = false) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const status = await api.call('status', {
          mode: 'composer', ...(sessionId ? { sessionId } : {}), ...(fresh || attempt ? { fresh: true } : {})
        }, signal);
        if (status.settings.providerId !== 'whisper-local' || status.engine?.ready || attempt === statusDelays.length) return status;
      } catch (error) {
        if (attempt === statusDelays.length || !retryableStatus(error)) throw error;
      }
      await waitFor(statusDelays[attempt], signal);
    }
  }
  function useLoad(load, dependencies) {
    const [state, set] = useState({ loading: true }); const revision = useRef(0);
    useEffect(() => { const controller = new AbortController(); const current = ++revision.current; set(previous => ({ ...previous, loading: true, error: undefined })); Promise.resolve().then(() => load(controller.signal)).then(value => { if (!controller.signal.aborted && revision.current === current) set({ value, loading: false }); }, error => { if (!controller.signal.aborted && revision.current === current) set(previous => ({ ...previous, error: errorText(error), loading: false })); }); return () => controller.abort(); }, dependencies);
    return state;
  }

  function editable(node) {
    if (!node || node.isConnected === false || node.readOnly || node.disabled || node.matches?.(':disabled') ||
        node.closest?.('[inert], [aria-disabled="true"], [aria-readonly="true"], [data-composer-card], .lv-dictation-panel') ||
        /password|one-time-code|cc-|secret|api[-_ ]?key|token|пароль|токен|секретный ключ/i.test([node.autocomplete, node.id, node.name, node.placeholder, node.getAttribute?.('aria-label')].join(' '))) return false;
    return node.tagName === 'TEXTAREA' || (node.tagName === 'INPUT' && ['text', 'search', 'tel', 'url'].includes(node.type));
  }
  function focusedField() {
    const node = typeof document === 'undefined' ? null : document.activeElement;
    if (!node || node.closest?.('[data-composer-card]')) return null;
    if (editable(node) && Number.isInteger(node.selectionStart) && Number.isInteger(node.selectionEnd)) {
      return { node, value: node.value, start: node.selectionStart, end: node.selectionEnd };
    }
    // Never redirect a shortcut in a protected/unsupported editor or modal to a background chat.
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName) || node.isContentEditable ||
        node.closest?.('[role="textbox"], [role="dialog"], dialog, .lv-dictation-panel')) return false;
    return null;
  }
  function insertField({ node, value, start, end }, transcript) {
    try {
      if (!editable(node) || node.value !== value) return false;
      const single = node.tagName === 'INPUT';
      const text = single ? transcript.replace(/[\r\n]+/g, ' ') : transcript;
      const next = value.slice(0, start) + text + value.slice(end);
      if (node.maxLength >= 0 && next.length > node.maxLength) return false;
      const doc = node.ownerDocument, view = doc.defaultView;
      const focused = doc.activeElement === node;
      if (focused && doc.execCommand) {
        // Chromium preserves the native undo stack and emits input for controlled forms.
        node.setSelectionRange(start, end);
        doc.execCommand('insertText', false, text);
        if (node.value !== value || next === value) return node.value === next;
      }
      if (!editable(node) || node.value !== value) return false;
      // Use the prototype setter so React's own value tracker sees the change.
      const proto = (single ? view.HTMLInputElement : view.HTMLTextAreaElement).prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, next);
      node.setSelectionRange(start + text.length, start + text.length);
      node.dispatchEvent(new view.Event('input', { bubbles: true }));
      return node.value === next;
    } catch { return false; }
  }

  const isPolishFailure = res => Boolean(res?.fallbackReason) && !['disabled', 'empty-input'].includes(res.fallbackReason);
  const mapCaptureNotice = error => {
    const classified = typeof classifyCaptureError === 'function'
      ? classifyCaptureError(error)
      : (/NotAllowedError|PermissionDeniedError/i.test(String(error?.name ?? '')) || /permission denied|not allowed/i.test(String(error?.message ?? error ?? '')) ? 'micPermissionDenied' : null);
    if (classified) return { key: classified, detail: errorText(error) };
    return { text: errorText(error) };
  };

  /**
   * One dictation per page, owned by the plugin rather than by a composer. Switching chats,
   * opening Plugins, blurring or hiding the window never stops it; only Stop, Cancel, the
   * Option hotkey, the duration limit or plugin disposal do. Fragments are recognized serially
   * while recording continues, carrying the tail of the previous fragment into Whisper's prompt.
   */
  function createDictation(api, { onHotkeyStateChange } = {}) {
    const listeners = new Set(), views = new Map(), composers = new Set();
    let preparing = null, run = null, hotkey = 'option', postProcessMode = 'off', settingsRevision = -1;
    let snapshot = Object.freeze({ phase: 'idle', sessionId: null, startedAt: 0, done: 0, failed: 0, queued: 0, pending: Object.freeze({}), notices: Object.freeze({}) });
    const publish = patch => {
      snapshot = Object.freeze({ ...snapshot, ...patch });
      for (const listener of [...listeners]) { try { listener(); } catch {} }
      onHotkeyStateChange?.();
    };
    const entry = (map, key, value) => { const next = { ...map }; if (value === undefined) delete next[key]; else next[key] = Object.freeze(value); return Object.freeze(next); };
    const setPending = (sessionId, value) => publish({ pending: entry(snapshot.pending, sessionId, value) });
    const setNotice = (sessionId, value) => publish({ notices: entry(snapshot.notices, sessionId, value) });
    const capturePoint = actions => { try { return actions?.captureInsertion(); } catch { return undefined; } };
    const insert = (actions, text, span) => { try { return Boolean(actions && span && actions.insertText(text, span)); } catch { return false; } };
    const latestView = sessionId => { const set = views.get(sessionId); return set?.size ? [...set].at(-1) : undefined; };
    function syncSettings(settingsObj, { force = false } = {}) {
      if (!settingsObj || typeof settingsObj !== 'object') return;
      const rev = Number.isSafeInteger(settingsObj.revision) ? settingsObj.revision : null;
      if (!force && settingsRevision >= 0 && (rev === null || rev <= settingsRevision)) return;
      if (rev !== null) settingsRevision = force ? rev : Math.max(settingsRevision, rev);
      if (VALID_HOTKEYS.has(settingsObj.hotkey)) {
        const changed = hotkey !== settingsObj.hotkey;
        hotkey = settingsObj.hotkey;
        if (changed) onHotkeyStateChange?.();
      }
      if (['off', 'light', 'clean', 'structured'].includes(settingsObj.postProcess?.mode)) postProcessMode = settingsObj.postProcess.mode;
    }

    function deliver(current, text) {
      if (current.field) {
        if (!insertField(current.field, text)) setPending(FIELD, text);
        return;
      }
      const target = latestView(current.sessionId) ?? current.actions;
      if (insert(target, text, capturePoint(target) ?? current.insertion)) return;
      setPending(current.sessionId, text);
    }
    function claim(sessionId, actions) {
      if (sessionId === FIELD) return;
      const text = snapshot.pending[sessionId]; if (!text) return;
      if (insert(actions, text, capturePoint(actions))) setPending(sessionId, undefined);
    }
    async function recognize(current, job) {
      const payload = {
        ...current.selection,
        audioBase64: toBase64(job.bytes),
        dictationId: current.dictationId,
        segment: job.index,
        ...(current.previousText ? { previousText: current.previousText.slice(-300) } : {})
      };
      for (let attempt = 0; ; attempt++) {
        try { return await api.call('transcribe', payload, current.controller.signal); }
        catch (error) { if (current.controller.signal.aborted || attempt >= 2 || !transient(error)) throw error; await waitFor(1000 * (attempt + 1), current.controller.signal); }
      }
    }
    function enqueuePolish(current, index, text) {
      if (!postProcessMode || postProcessMode === 'off' || !text || text.trim().length < 12) return;
      current.polishQueue.push({ index, text: text.trim() });
      void pumpPolish(current);
    }
    async function pumpPolish(current) {
      if (current.polishBusy || !current.polishQueue.length || run !== current || current.controller.signal.aborted || current.polishSkipped) return;
      current.polishBusy = true;
      const item = current.polishQueue.shift();
      const ctrl = new AbortController();
      current.bgPolishController = ctrl;
      try {
        const sig = AbortSignal.any([current.controller.signal, ctrl.signal]);
        const res = await api.call('polish', {
          text: item.text,
          ...current.polishScope,
          segment: item.index
        }, sig);
        if (run === current && !current.controller.signal.aborted) {
          if (isPolishFailure(res)) {
            current.polishFallbackReason = res.fallbackReason;
          } else if (typeof res?.text === 'string' && res.text.trim()) {
            current.polished[item.index] = res.text.trim();
          }
        }
      } catch (error) {
        if (run === current && !current.controller.signal.aborted && !current.polishSkipped && !ctrl.signal.aborted) {
          current.polishFallbackReason = errorText(error);
        }
      } finally {
        if (current.bgPolishController === ctrl) current.bgPolishController = null;
        current.polishBusy = false;
        if (run === current) {
          if (current.polishQueue.length && !current.stopping && !current.polishSkipped) void pumpPolish(current);
          else current.polishDrained?.();
        }
      }
    }
    const drainPolish = current => current.polishBusy ? new Promise(resolve => { current.polishDrained = () => { current.polishDrained = undefined; resolve(); }; }) : Promise.resolve();
    function enqueue(current, bytes) { current.queue.push({ index: current.next++, bytes }); publish({ queued: current.queue.length + (current.busy ? 1 : 0) }); void pump(current); }
    async function pump(current) {
      if (current.busy || !current.queue.length || run !== current) return;
      current.busy = true; const job = current.queue.shift();
      try {
        const result = await recognize(current, job);
        if (run === current) {
          current.results[job.index] = result;
          if (typeof result?.text === 'string' && result.text.trim()) {
            current.previousText = `${current.previousText} ${result.text.trim()}`.trim().slice(-400);
            if (!current.stopping && !current.polishSkipped && postProcessMode && postProcessMode !== 'off') enqueuePolish(current, job.index, result.text);
          }
          publish({ done: snapshot.done + 1 });
        }
      }
      catch (error) { if (run === current && !current.controller.signal.aborted) { current.failed++; current.lastError = errorText(error); publish({ failed: current.failed }); } }
      finally { current.busy = false; if (run === current) { publish({ queued: current.queue.length }); if (current.queue.length) void pump(current); else current.drained?.(); } }
    }
    const drain = current => current.busy || current.queue.length ? new Promise(resolve => { current.drained = () => { current.drained = undefined; resolve(); }; }) : Promise.resolve();
    async function finish(current, stopError) {
      const validPairs = current.results
        .map((result, index) => ({ result, index }))
        .filter(({ result }) => result && (current.field ? result.target === 'field' : result.project?.id === current.selection.expectedProjectId));
      const nonEmptyPairs = validPairs
        .map(({ result, index }) => ({ result, index, raw: typeof result.text === 'string' ? result.text.trim() : '' }))
        .filter(({ raw }) => raw.length > 0);
      const failure = stopError ? errorText(stopError) : current.lastError;
      if (failure) setNotice(current.sessionId, validPairs.length || current.failed > 1 ? { key: 'partialFailure', detail: failure } : { text: failure });
      if (!nonEmptyPairs.length) {
        if (!failure && current.recordedSeconds >= 0.4) setNotice(current.sessionId, { key: 'noSpeech' });
        return;
      }
      const activeMode = postProcessMode;
      const assembleInOrder = () => {
        const parts = [];
        for (const { index, raw } of nonEmptyPairs) {
          if (current.absorbed.has(index)) continue;
          if (current.polished[index] !== undefined) parts.push(current.polished[index]);
          else parts.push(raw);
        }
        return parts.filter(Boolean).join(activeMode === 'structured' ? '\n\n' : ' ');
      };
      if (activeMode && activeMode !== 'off' && run === current && !current.controller.signal.aborted) {
        current.polishController = new AbortController();
        publish({ phase: 'polishing' });
        try {
          current.polishQueue.length = 0;
          await drainPolish(current);
          if (run !== current || current.controller.signal.aborted) return;
          if (!current.polishSkipped) {
            const runs = [];
            let activeRun = null;
            for (const item of nonEmptyPairs) {
              if (current.polished[item.index] === undefined) {
                if (!activeRun) { activeRun = { indices: [item.index], texts: [item.raw] }; runs.push(activeRun); }
                else { activeRun.indices.push(item.index); activeRun.texts.push(item.raw); }
              } else {
                activeRun = null;
              }
            }
            const polishSignal = AbortSignal.any([current.controller.signal, current.polishController.signal]);
            let hadFinishFailure = false;
            for (const unpolishedRun of runs) {
              if (current.polishSkipped || run !== current || current.controller.signal.aborted) break;
              const runText = unpolishedRun.texts.join(' ');
              const segField = unpolishedRun.indices.length === 1
                ? { segment: unpolishedRun.indices[0] }
                : { segments: unpolishedRun.indices };
              const polished = await api.call('polish', {
                text: runText,
                ...current.polishScope,
                ...segField
              }, polishSignal);
              if (run !== current || current.controller.signal.aborted) return;
              if (isPolishFailure(polished)) {
                hadFinishFailure = true;
                current.polishFallbackReason = polished.fallbackReason;
              } else if (typeof polished?.text === 'string' && polished.text.trim()) {
                current.polished[unpolishedRun.indices[0]] = polished.text.trim();
                for (let k = 1; k < unpolishedRun.indices.length; k++) current.absorbed.add(unpolishedRun.indices[k]);
              }
            }
            const allCovered = nonEmptyPairs.every(({ index }) => current.polished[index] !== undefined || current.absorbed.has(index));
            if (!hadFinishFailure && !current.polishSkipped && allCovered) {
              current.polishFallbackReason = null;
            }
          }
        } catch (error) {
          if (run === current && !current.controller.signal.aborted && !current.polishSkipped) {
            current.polishFallbackReason = errorText(error);
          }
        } finally {
          current.polishController = null;
        }
      }
      if (run !== current || current.controller.signal.aborted) return;
      const text = assembleInOrder();
      if (!failure && !current.polishSkipped && current.polishFallbackReason) {
        setNotice(current.sessionId, { key: 'polishFallback', detail: current.polishFallbackReason });
      }
      deliver(current, text);
    }
    async function start({ sessionId, inputActions, status, field, preparation }) {
      if (run || (field ? !preparation || preparing !== preparation : snapshot.phase !== 'idle')) return false;
      syncSettings(status?.settings);
      const current = {
        sessionId, dictationId: api.id(), previousText: '', actions: inputActions, insertion: capturePoint(inputActions),
        controller: new AbortController(), queue: [], results: [], polished: {}, absorbed: new Set(),
        polishQueue: [], polishBusy: false, polishSkipped: false, polishFallbackReason: null,
        next: 0, busy: false, failed: 0, recordedSeconds: 0,
        field,
        selection: field ? { target: 'field' } : { sessionId, expectedProjectId: status.currentProject.id }
      };
      current.polishScope = field ? { useChatContext: false }
        : { sessionId, projectId: status.currentProject.id, dictationId: current.dictationId };
      preparing = null;
      run = current; setPending(sessionId, undefined); setNotice(sessionId, undefined);
      publish({ phase: 'requesting', sessionId, startedAt: Date.now(), done: 0, failed: 0, queued: 0 });
      const segmentSeconds = Math.max(5, Math.min(28, (status.audio?.maxSeconds ?? 120) - 5));
      try {
        const capture = api.capture({ maxSeconds: MAX_RECORDING_SECONDS, segmentSeconds,
          onState: value => { if (run === current && ['requesting', 'recording', 'decoding'].includes(value) && !['transcribing', 'polishing'].includes(snapshot.phase)) publish({ phase: value, ...(value === 'recording' ? { startedAt: Date.now() } : {}) }); },
          onSegment: bytes => { if (run === current) enqueue(current, bytes); },
          onLimit: () => { if (run === current) void stop(); } });
        current.capture = capture;
        await capture.start(current.controller.signal);
        return true;
      } catch (error) {
        try { await current.capture?.dispose?.(); } catch {}
        if (run === current) {
          run = null;
          if (!current.controller.signal.aborted) setNotice(sessionId, mapCaptureNotice(error));
          publish({ phase: 'idle', sessionId: null });
        }
        return false;
      }
    }
    async function stop() {
      const current = run; if (!current || snapshot.phase !== 'recording' || current.stopping) return; current.stopping = true;
      current.recordedSeconds = Number(current.capture?.elapsed?.() ?? 0);
      publish({ phase: 'decoding' }); let bytes, stopError;
      try { bytes = await current.capture.stop(); } catch (error) { stopError = error; }
      try { await current.capture.dispose(); } catch {}
      if (run !== current) return;
      try {
        if (bytes?.length) enqueue(current, bytes);
        publish({ phase: 'transcribing' }); await drain(current);
        if (run === current) await finish(current, current.controller.signal.aborted ? undefined : stopError);
      } finally { if (run === current) { run = null; publish({ phase: 'idle', sessionId: null, queued: 0 }); } }
    }
    async function cancel() {
      preparing?.abort(); preparing = null;
      const current = run; run = null;
      if (current) { current.bgPolishController?.abort(); current.polishController?.abort(); current.controller.abort(); current.queue.length = 0; current.polishQueue.length = 0; current.drained?.(); current.polishDrained?.(); try { await current.capture?.dispose?.(); } catch {} }
      if (snapshot.phase !== 'idle') publish({ phase: 'idle', sessionId: null, queued: 0 });
    }
    function skipPolish() {
      if (run) run.polishSkipped = true;
      if (run?.bgPolishController) run.bgPolishController.abort();
      if (run?.polishController) run.polishController.abort();
    }
    function pickActiveComposer() {
      const list = [...composers];
      if (!list.length) return undefined;
      const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeElement) {
        const focused = list.find(item => {
          const el = item.rootRef?.current;
          const card = el?.closest?.('[data-composer-card]') ?? el;
          return card && typeof card.contains === 'function' && card.contains(activeElement);
        });
        if (focused) return focused;
      }
      const hasDom = list.some(item => item.rootRef?.current);
      if (hasDom) {
        const visible = [...list].reverse().find(item => {
          const el = item.rootRef?.current;
          if (!el || el.isConnected === false) return false;
          const rect = el.getBoundingClientRect?.();
          if (rect) return rect.width > 0 || rect.height > 0;
          return el.offsetParent !== null;
        });
        return visible;
      }
      return list.at(-1);
    }
    async function startField(field) {
      if (snapshot.pending[FIELD]) return false;
      const controller = new AbortController(), shortcut = hotkey;
      preparing = controller;
      setNotice(FIELD, undefined);
      publish({ phase: 'requesting', sessionId: FIELD, startedAt: Date.now() });
      try {
        const status = await loadVoiceStatus(api, null, controller.signal);
        controller.signal.throwIfAborted();
        syncSettings(status.settings);
        if (field.node.value !== field.value || hotkey !== shortcut || hotkey === 'off' || document.activeElement !== field.node || !editable(field.node)) return false;
        if (status.settings.providerId === 'whisper-local' && !status.engine?.ready) {
          setNotice(FIELD, { key: 'engineUnavailable' });
          return false;
        }
        return await start({ sessionId: FIELD, status, field, preparation: controller });
      } catch (error) {
        if (!controller.signal.aborted) setNotice(FIELD, mapCaptureNotice(error));
        return false;
      } finally {
        if (preparing === controller) {
          preparing = null;
          publish({ phase: 'idle', sessionId: null });
        }
      }
    }
    function toggleFromHotkey() {
      if (snapshot.phase === 'recording') return stop();
      if (snapshot.phase === 'polishing') { skipPolish(); return true; }
      if (snapshot.phase !== 'idle') return false;
      const field = focusedField();
      if (field !== null) return field && startField(field);
      const composer = pickActiveComposer();
      if (!composer || !composer.canStart()) return false;
      return composer.start();
    }

    const elapsed = () => { const measured = run?.capture?.elapsed?.(); return Number.isFinite(measured) ? measured : snapshot.startedAt && snapshot.phase !== 'idle' ? (Date.now() - snapshot.startedAt) / 1000 : 0; };
    return {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      start, stop, cancel, skipPolish, toggleFromHotkey, syncSettings,
      dismissField() { setNotice(FIELD, undefined); setPending(FIELD, undefined); },
      getHotkey: () => hotkey,
      setHotkey(value) { if (VALID_HOTKEYS.has(value)) { const changed = hotkey !== value; hotkey = value; if (changed) onHotkeyStateChange?.(); } },
      getPostProcessMode: () => postProcessMode,
      setPostProcessMode(value) { if (['off', 'light', 'clean', 'structured'].includes(value)) postProcessMode = value; },
      registerComposer(entry) { composers.add(entry); return () => composers.delete(entry); },
      level: () => { try { return run?.capture?.level?.() ?? 0; } catch { return 0; } },
      elapsed,
      recordedSeconds: () => Math.max(Number(run?.recordedSeconds ?? 0), elapsed()),
      attach(sessionId, actions) {
        if (!sessionId || !actions) return () => {};
        const set = views.get(sessionId) ?? new Set(); set.add(actions); views.set(sessionId, set); claim(sessionId, actions);
        return () => { set.delete(actions); if (!set.size && views.get(sessionId) === set) views.delete(sessionId); };
      },
      notify(sessionId, notice) { setNotice(sessionId, notice); },
      clearNotice(sessionId) { if (snapshot.notices[sessionId]) setNotice(sessionId, undefined); },
      async dispose() { await cancel(); listeners.clear(); views.clear(); composers.clear(); }
    };
  }

  function useStore(store) {
    const [value, setValue] = useState(() => store?.getSnapshot());
    useEffect(() => { if (!store) return; const update = () => setValue(store.getSnapshot()); const unsubscribe = store.subscribe(update); update(); return unsubscribe; }, [store]);
    return value ?? store?.getSnapshot();
  }
  function useTicker(active, ms = 1000) {
    const [, setTick] = useState(0);
    useEffect(() => { if (!active) return; let timer; const loop = () => { setTick(value => value + 1); timer = setTimeout(loop, ms); }; timer = setTimeout(loop, ms); return () => clearTimeout(timer); }, [active, ms]);
  }
  function Waveform({ dictation, label }) {
    const canvas = useRef(), clock = useRef();
    useEffect(() => {
      const element = canvas.current, view = element?.ownerDocument?.defaultView, context = element?.getContext?.('2d');
      if (!element || !view?.requestAnimationFrame || !context) return;
      const reduced = Boolean(view.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      const BAR = 3, STEP = 6, INTERVAL = 66, history = new Float32Array(720);
      let head = 0, peak = 0, last, frame, width = 0, height = 0, ratio = 1, color = '', colorAt = -Infinity, text = '';
      const resize = () => { ratio = view.devicePixelRatio || 1; width = element.clientWidth; height = element.clientHeight; element.width = Math.max(1, Math.round(width * ratio)); element.height = Math.max(1, Math.round(height * ratio)); };
      const observer = view.ResizeObserver ? new view.ResizeObserver(resize) : null; observer?.observe(element); resize();
      const draw = now => {
        last ??= now; peak = Math.max(peak, dictation.level());
        if (now - last >= INTERVAL) {
          const steps = Math.min(history.length, Math.floor((now - last) / INTERVAL));
          for (let i = 0; i < steps; i++) { head = (head + 1) % history.length; history[head] = i === steps - 1 ? peak : 0; }
          last = steps === history.length ? now : last + steps * INTERVAL; peak = 0;
        }
        if (now - colorAt > 1000) { color = view.getComputedStyle(element).color; colorAt = now; }
        const progress = Math.min(1, (now - last) / INTERVAL), shift = reduced ? 0 : progress * STEP, middle = height / 2, tallest = Math.max(BAR, height - 2);
        context.setTransform(ratio, 0, 0, ratio, 0, 0); context.clearRect(0, 0, width, height); context.fillStyle = color; context.beginPath();
        for (let i = 0; ; i++) {
          const x = width - BAR - i * STEP - shift; if (x < -BAR || i >= history.length) break;
          const grow = i === 0 && !reduced ? 1 - Math.pow(1 - Math.min(1, progress * 1.6), 3) : 1;
          const size = BAR + Math.pow(history[(head - i + history.length) % history.length], 1.15) * (tallest - BAR) * grow;
          if (context.roundRect) context.roundRect(x, middle - size / 2, BAR, size, BAR / 2); else context.rect(x, middle - size / 2, BAR, size);
        }
        context.fill();
        const next = formatClock(dictation.elapsed()); if (next !== text && clock.current) { text = next; clock.current.textContent = next; }
        frame = view.requestAnimationFrame(draw);
      };
      frame = view.requestAnimationFrame(draw);
      return () => { view.cancelAnimationFrame?.(frame); observer?.disconnect(); };
    }, [dictation]);
    return h(React.Fragment, null, h('canvas', { ref: canvas, className: 'lv-wave', role: 'img', 'aria-label': label }), h('span', { ref: clock, className: 'lv-clock', 'aria-hidden': true }, formatClock(dictation.elapsed())));
  }
  function Elsewhere({ dictation, snapshot, t }) {
    const recording = snapshot.phase === 'recording'; useTicker(recording);
    if (!recording) return h('span', { className: 'lv-processing', title: t(snapshot.phase), 'aria-hidden': true }, h('span', { className: 'lv-spinner' }));
    const label = t('recordingElsewhere');
    return h('button', { type: 'button', className: 'lv-elsewhere', title: label, 'aria-label': label, onMouseDown: event => event.preventDefault(), onClick: () => dictation.stop() }, h('span', { className: 'lv-rec-dot', 'aria-hidden': true }), h('span', { 'aria-hidden': true }, formatClock(dictation.elapsed())));
  }
  function RecordingMark(props) {
    const { api, sessionId } = props; const t = key => tx(props, key); const dictation = api.dictation;
    const snapshot = useStore(dictation); const active = Boolean(dictation) && snapshot.phase !== 'idle' && snapshot.sessionId === sessionId;
    const recording = active && snapshot.phase === 'recording'; useTicker(recording);
    if (!active) return null;
    const label = recording ? `${t('recordingInChat')} · ${formatClock(dictation.elapsed())}` : t('transcribing');
    return h('span', { className: `lv-mark${recording ? '' : ' lv-mark--busy'}`, role: 'img', title: label, 'aria-label': label }, !styleState.hasComposerHeadStyle && h('style', null, markCss), h('i'), h('i'), h('i'), h('i'));
  }

  function FieldOverlay(props) {
    const { api } = props, t = key => tx(props, key), dictation = api.dictation;
    const snapshot = useStore(dictation);
    const busy = snapshot.sessionId === FIELD, recording = busy && snapshot.phase === 'recording';
    const pending = snapshot.pending[FIELD], notice = snapshot.notices[FIELD];
    useEffect(() => {
      const controller = new AbortController();
      loadVoiceStatus(api, null, controller.signal).then(status => {
        if (!controller.signal.aborted) dictation.syncSettings(status.settings);
      }).catch(() => {});
      return () => controller.abort();
    }, [api]);
    const panel = useRef();
    const visible = Boolean(busy || pending || notice);
    useEffect(() => {
      if (visible && panel.current?.isConnected && panel.current.showPopover && !panel.current.matches(':popover-open')) panel.current.showPopover?.();
    }, [visible]);
    if (!visible) return null;
    const cancel = busy ? t('cancel') : t('closeField');
    const message = notice && (notice.key ? `${t(notice.key)}${notice.detail && notice.key !== 'micPermissionDenied' ? `: ${notice.detail}` : ''}` : summarize(notice.text, t));
    return h('div', {
      ref: panel, popover: 'manual', className: 'lv-root lv-dictation-panel',
      onMouseDown: event => { if (event.target.tagName !== 'TEXTAREA') event.preventDefault(); },
      onPointerDown: event => event.stopPropagation(), onClick: event => event.stopPropagation()
    }, h(ComposerStyle),
    h('div', { className: 'lv-row' },
      busy && h('span', { className: recording ? 'lv-rec-dot' : 'lv-spinner', 'aria-hidden': true }),
      h('span', { role: 'status', title: notice?.detail ?? notice?.text },
        busy ? t(snapshot.phase) : pending ? t('fieldChanged') : message),
      recording && h(Waveform, { dictation, label: t('waveform') }),
      recording && h('button', { type: 'button', className: 'lv-field-ok', 'aria-label': 'OK', title: t('fieldInsert'), onClick: () => dictation.stop() }, 'OK'),
      busy && snapshot.phase === 'polishing' && h('button', { type: 'button', className: 'lv-ghost', onClick: () => dictation.skipPolish() }, t('skipPolish')),
      h('button', { type: 'button', className: 'lv-control', 'aria-label': cancel, title: cancel,
        onClick: () => busy ? dictation.cancel() : dictation.dismissField() }, h(ControlIcon, { kind: 'close' }))),
    pending && h('textarea', { readOnly: true, rows: 4, value: pending, 'aria-label': t('fieldChanged'), onFocus: event => event.target.select() }));
  }

  function VoiceActivity(props) {
    const { api, sessionId, inputActions, locked, onActiveChange } = props; const t = key => tx(props, key);
    const dictation = api.dictation; const snapshot = useStore(dictation);
    const [refresh, setRefresh] = useState(0), [armed, setArmed] = useState(false);
    const root = useRef(), stateRef = useRef(), armedRef = useRef(false);
    armedRef.current = armed;
    const status = useLoad(signal => loadVoiceStatus(api, sessionId, signal, refresh > 0), [sessionId, refresh]);
    const unavailable = !status.loading && !status.error && status.value?.settings.providerId === 'whisper-local' && !status.value.engine?.ready;
    useEffect(() => {
      if (status.loading || !(unavailable || (status.error && retryableStatus(status.error)))) return;
      const retry = () => setRefresh(value => value + 1);
      window.addEventListener('focus', retry);
      window.addEventListener('online', retry);
      return () => { window.removeEventListener('focus', retry); window.removeEventListener('online', retry); };
    }, [status.loading, status.error, unavailable]);
    const mine = snapshot.phase !== 'idle' && snapshot.sessionId === sessionId, elsewhere = snapshot.phase !== 'idle' && !mine && snapshot.sessionId !== FIELD;
    const phase = mine ? snapshot.phase : 'idle', notice = snapshot.notices[sessionId];
    const isReady = Boolean(!status.loading && !status.error && status.value && (status.value.settings.providerId !== 'whisper-local' || status.value.engine?.ready));

    useEffect(() => { if (status.value?.settings) dictation.syncSettings(status.value.settings); }, [status.value?.settings]);
    useEffect(() => dictation.attach(sessionId, inputActions), [sessionId, inputActions]);
    useEffect(() => { onActiveChange?.(mine); return () => onActiveChange?.(false); }, [mine, onActiveChange]);
    useEffect(() => { if (!armed) return; const timer = setTimeout(() => setArmed(false), 3000); return () => clearTimeout(timer); }, [armed]);

    function start() {
      const current = status.value; if (!current?.currentProject) { dictation.notify(sessionId, { key: 'needsProject' }); return false; }
      if (locked || !isReady || snapshot.phase !== 'idle') return false;
      return dictation.start({ sessionId, inputActions, status: current });
    }
    stateRef.current = { canStart: () => !locked && isReady && snapshot.phase === 'idle', start };
    useEffect(() => dictation.registerComposer({ sessionId, rootRef: root, canStart: () => stateRef.current.canStart(), start: () => stateRef.current.start() }), [dictation, sessionId]);

    function requestCancel() {
      const currentPhase = dictation.getSnapshot().phase;
      const needsConfirm = ['recording', 'decoding', 'transcribing'].includes(currentPhase)
        && !armedRef.current
        && dictation.recordedSeconds() >= CONFIRM_CANCEL_AFTER;
      if (needsConfirm) { armedRef.current = true; setArmed(true); return; }
      armedRef.current = false; setArmed(false); return dictation.cancel();
    }
    useEffect(() => {
      if (!mine) { armedRef.current = false; setArmed(false); return; }
      const key = event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
        const target = event.target;
        if (target && typeof target.closest === 'function' && target.closest('[role="dialog"], dialog, [role="menu"], [role="listbox"], select')) return;
        event.preventDefault();
        if (dictation.getSnapshot().phase === 'polishing') { dictation.skipPolish(); return; }
        void requestCancel();
      };
      window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
    }, [mine, phase]);
    const noticeText = notice ? (notice.key ? `${t(notice.key)}${notice.detail && notice.key !== 'micPermissionDenied' ? `: ${notice.detail}` : ''}` : notice.text) : '';
    const problem = noticeText || status.error || (unavailable ? t('engineUnavailable') : ''); const micLabel = problem ? summarize(problem, t) : t('record');
    const cancelLabel = armed ? t('confirmCancel') : t('cancel');
    return h('div', { ref: root, className: `lv-root lv-activity${phase === 'recording' ? ' lv-activity--live' : mine ? ' lv-activity--busy' : ''}`, 'aria-busy': mine }, h(ComposerStyle),
      !mine && !elsewhere && h('button', { type: 'button', className: 'lv-control lv-control--mic', title: micLabel, 'aria-label': micLabel, disabled: locked || !isReady || snapshot.sessionId === FIELD, onMouseDown: event => event.preventDefault(), onClick: start }, h(Icon)),
      elsewhere && h(Elsewhere, { dictation, snapshot, t }),
      mine && h('span', { role: 'status', className: 'lv-sr-only' }, t(phase)),
      phase === 'recording' && h('button', { type: 'button', className: 'lv-control lv-control--active', title: t('stop'), 'aria-label': t('stop'), onMouseDown: event => event.preventDefault(), onClick: () => dictation.stop() }, h(ControlIcon, { kind: 'stop' })),
      mine && phase !== 'recording' && h('span', { className: 'lv-processing', title: t(phase), 'aria-hidden': true }, h('span', { className: 'lv-spinner' })),
      mine && h('button', { type: 'button', className: `lv-control lv-control--active${armed ? ' lv-control--armed' : ''}`, title: cancelLabel, 'aria-label': cancelLabel, onMouseDown: event => event.preventDefault(), onClick: requestCancel }, h(ControlIcon, { kind: 'close' })),
      mine && phase !== 'recording' && h('span', { className: 'lv-phase-label', 'aria-hidden': true }, t(phase)),
      mine && phase === 'polishing' && h('button', { type: 'button', className: 'lv-elsewhere', title: t('skipPolish'), 'aria-label': t('skipPolish'), onMouseDown: event => event.preventDefault(), onClick: () => dictation.skipPolish() }, t('skipPolish')),
      phase === 'recording' && h(Waveform, { dictation, label: t('waveform') }),
      problem && !mine && h('span', { role: 'alert', className: 'lv-notice', title: notice?.detail ?? problem }, h('span', { className: 'lv-notice-text' }, summarize(problem, t)), h('button', { type: 'button', className: 'lv-control', title: t('refresh'), 'aria-label': t('refresh'), onClick: () => { dictation.clearNotice(sessionId); setRefresh(value => value + 1); } }, h(ControlIcon, { kind: 'refresh' }))));
  }

  return {
    composerCss: composerBaseCss,
    voiceCss,
    markCss,
    styleState,
    FIELD,
    createDictation,
    FieldOverlay,
    VoiceActivity,
    RecordingMark,
    helpers: { tx, errorText, summarize, ControlIcon, useLoad, useTicker, formatClock }
  };
}
