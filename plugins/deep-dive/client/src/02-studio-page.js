    function DeepDiveSidebarIcon({ size = 18 } = {}) {
      return h('svg', { width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 17, cy: 17, r: 11.5, stroke: 'currentColor', strokeWidth: 2.6, strokeDasharray: '5 2.5' }),
        h('path', { fill: 'currentColor', d: 'M13 11.5L26.5 17.5L20 19.8L17.5 26.5L13 11.5Z' }));
    }

    function DeepDiveStudioPage({ store, t }) {
      const [, setTick] = useState(0);
      const [commandText, setCommandText] = useState('');
      const [exclText, setExclText] = useState('');

      useEffect(() => {
        const unsub = store.subscribe(() => setTick(n => n + 1));
        void store.refresh();
        return unsub;
      }, [store]);

      const snap = store.state;
      const live = snap.live || {};
      const perms = live.permissions || {};
      const tr = (key) => (typeof t === 'function' ? t(key) : key);

      const statusTone = live.status === 'error' ? 'is-err'
        : (live.status === 'awaiting_approval' || live.status === 'paused_human') ? 'is-warn'
        : live.sessionActive ? 'is-ok' : '';

      const onSendCommand = async (e) => {
        e?.preventDefault?.();
        const text = commandText.trim();
        if (!text) return;
        setCommandText('');
        await store.runAction('cmd', () => store.api(API.COMMAND, { text, source: 'studio' }));
      };

      const updateSetting = (patch) => store.runAction('settings', () => store.api(API.SETTINGS, patch));

      return h('div', { className: 'dd-root' },
        // 1. Hero Header & Session Controls
        h('section', { className: 'dd-card' },
          h('div', { className: 'dd-between' },
            h('div', null,
              h('h1', { className: 'dd-title' }, tr('panel.label')),
              h('p', { className: 'dd-sub' }, tr('panel.subtitle'))),
            h('div', { className: 'dd-row' },
              h('span', { className: `dd-badge ${statusTone}` }, tr(`status.${live.status || 'stopped'}`)),
              h('span', { className: `dd-badge ${live.memoryConnected ? 'is-ok' : ''}` },
                live.memoryConnected ? tr('memory.connected') : tr('memory.standalone')))),
          (snap.error || live.lastError) && h('div', { className: 'dd-badge is-err', role: 'alert' }, snap.error || live.lastError),
          h('div', { className: 'dd-row' },
            !live.sessionActive
              ? h('button', {
                  type: 'button', className: 'dd-btn dd-btn-primary', disabled: Boolean(snap.busy),
                  onClick: () => void store.runAction('start', () => store.api(API.SESSION, { action: 'start' })),
                }, tr('actions.launch'))
              : h('button', {
                  type: 'button', className: 'dd-btn dd-btn-danger', disabled: Boolean(snap.busy),
                  onClick: () => void store.runAction('stop', () => store.api(API.SESSION, { action: 'stop' })),
                }, tr('actions.stop')),
            h('button', {
              type: 'button', className: 'dd-btn', disabled: Boolean(snap.busy),
              onClick: () => void store.runAction('draw', () => store.api(API.OVERLAY, { drawActive: !live.drawActive, clickThrough: live.drawActive })),
            }, tr('actions.openDraw')),
            h('button', {
              type: 'button', className: 'dd-btn', disabled: Boolean(snap.busy),
              onClick: () => void store.runAction('clear', () => store.api(API.OVERLAY, { action: 'clear' })),
            }, tr('actions.clearOverlay')),
            h('button', {
              type: 'button', className: 'dd-btn', disabled: Boolean(snap.busy),
              onClick: () => void updateSetting({ micActive: !live.micActive }),
            }, live.micActive ? tr('voice.enabled') : tr('voice.muted')),
            h('button', {
              type: 'button', className: 'dd-btn', disabled: Boolean(snap.busy),
              onClick: () => void store.refresh(),
            }, tr('actions.refresh')))),

        // 2. Inline Approval Banner (when PolicyDaemon pauses on L3/L4 or Co-Pilot)
        live.pendingApproval && h('section', { className: 'dd-card', role: 'alert' },
          h('div', { className: 'dd-between' },
            h('strong', null, `${tr('approval.title')}: ${live.pendingApproval.summary || ''}`),
            h('div', { className: 'dd-row' },
              h('button', {
                type: 'button', className: 'dd-btn dd-btn-primary',
                onClick: () => void store.runAction('approve', () => store.api(API.APPROVAL, { id: live.pendingApproval.id, decision: 'approve' })),
              }, tr('actions.approve')),
              h('button', {
                type: 'button', className: 'dd-btn dd-btn-danger',
                onClick: () => void store.runAction('reject', () => store.api(API.APPROVAL, { id: live.pendingApproval.id, decision: 'reject' })),
              }, tr('actions.reject'))))),

        // 3. Direct Command Input Bar
        h('form', { className: 'dd-card', onSubmit: onSendCommand },
          h('div', { className: 'dd-row' },
            h('input', {
              type: 'text', className: 'dd-input', style: { flex: 1 },
              value: commandText,
              placeholder: tr('command.placeholder'),
              onChange: e => setCommandText(e.target.value),
            }),
            h('button', { type: 'submit', className: 'dd-btn dd-btn-primary', disabled: Boolean(snap.busy) || !commandText.trim() }, tr('actions.send'))),
          live.lastReply && h('p', { className: 'dd-sub' }, live.lastReply)),

        // 4. macOS Permissions Card
        h('section', { className: 'dd-card' },
          h('strong', null, tr('permissions.title')),
          h('div', { className: 'dd-grid' },
            ...[
              { key: 'screen', ok: perms.screenRecording, label: tr('permissions.screen') },
              { key: 'accessibility', ok: perms.accessibility, label: tr('permissions.accessibility') },
              { key: 'microphone', ok: perms.microphone, label: tr('permissions.microphone') },
            ].map(item => h('div', { key: item.key, className: 'dd-between' },
              h('span', { style: { fontSize: 12.5 } }, item.label),
              h('div', { className: 'dd-row' },
                h('span', { className: `dd-badge ${item.ok ? 'is-ok' : 'is-warn'}` },
                  item.ok ? tr('permissions.granted') : tr('permissions.missing')),
                !item.ok && h('button', {
                  type: 'button', className: 'dd-btn',
                  onClick: () => void store.api(API.PERMISSIONS, { open: item.key }),
                }, tr('actions.openSettings'))))))),

        // 5. Configuration Grid (Mode, Speed, Display, Vision Model, Hotkey, Colors, Exclusions)
        h('section', { className: 'dd-card' },
          h('div', { className: 'dd-grid' },
            h('label', { className: 'dd-field' },
              tr('mode.label'),
              h('select', { className: 'dd-select', value: live.mode || 'guide', onChange: e => void updateSetting({ mode: e.target.value }) },
                h('option', { value: 'guide' }, tr('mode.guide')),
                h('option', { value: 'co_pilot' }, tr('mode.co_pilot')),
                h('option', { value: 'autonomous_drive' }, tr('mode.autonomous_drive')))),
            h('label', { className: 'dd-field' },
              tr('speed.label'),
              h('select', { className: 'dd-select', value: live.actionSpeed || 'balanced', onChange: e => void updateSetting({ actionSpeed: e.target.value }) },
                h('option', { value: 'deliberate' }, tr('speed.deliberate')),
                h('option', { value: 'balanced' }, tr('speed.balanced')),
                h('option', { value: 'fast' }, tr('speed.fast')))),
            h('label', { className: 'dd-field' },
              tr('display.label'),
              h('select', {
                className: 'dd-select',
                value: live.selectedDisplayId != null ? String(live.selectedDisplayId) : (live.displayMode || 'primary'),
                onChange: e => {
                  const v = e.target.value;
                  if (v === 'primary' || v === 'active') void updateSetting({ displayMode: v, selectedDisplayId: null });
                  else void updateSetting({ displayMode: 'specific', selectedDisplayId: Number(v) });
                },
              },
                h('option', { value: 'primary' }, tr('display.primary')),
                h('option', { value: 'active' }, tr('display.active')),
                ...(live.displays || []).map(d => h('option', { key: d.displayId, value: String(d.displayId) },
                  `${d.name || 'Display'} (${Math.round(d.width)}×${Math.round(d.height)})`)))),
            h('label', { className: 'dd-field' },
              tr('model.label'),
              h('select', { className: 'dd-select', value: live.modelRoute || 'auto', onChange: e => void updateSetting({ modelRoute: e.target.value }) },
                h('option', { value: 'auto' }, tr('model.auto')),
                ...(snap.models || []).map(m => h('option', { key: m.id, value: m.id }, `${m.provider} / ${m.name}`)))),
            h('label', { className: 'dd-field' },
              tr('hotkey.label'),
              h('select', { className: 'dd-select', value: live.hotkey || 'ctrl+space', onChange: e => void updateSetting({ hotkey: e.target.value }) },
                h('option', { value: 'ctrl+space' }, 'Control + Space'),
                h('option', { value: 'opt+space' }, 'Option + Space'),
                h('option', { value: 'cmd+shift+space' }, 'Cmd + Shift + Space'))),
            h('label', { className: 'dd-field' },
              tr('overlay.layerLabel'),
              h('select', { className: 'dd-select', value: live.defaultLayer || 'above_content', onChange: e => void updateSetting({ defaultLayer: e.target.value }) },
                ...LAYERS.map(l => h('option', { key: l, value: l }, l))))),
          h('div', { className: 'dd-row' },
            h('span', { style: { fontSize: 12 } }, tr('overlay.colorLabel')),
            ...COLORS.map(hex => h('button', {
              key: hex, type: 'button',
              className: `dd-swatch${live.accentColor === hex ? ' is-active' : ''}`,
              style: { background: hex },
              'aria-label': hex,
              onClick: () => void updateSetting({ accentColor: hex }),
            }))),
          h('div', { className: 'dd-row' },
            h('input', {
              type: 'text', className: 'dd-input', style: { flex: 1 },
              value: exclText || (live.exclusions || []).join(', '),
              placeholder: tr('exclusions.placeholder'),
              'aria-label': tr('exclusions.label'),
              onChange: e => setExclText(e.target.value),
              onBlur: () => {
                const list = exclText.split(',').map(s => s.trim()).filter(Boolean);
                void updateSetting({ exclusions: list });
              },
            }))),

        // 6. Live Action Timeline
        h('section', { className: 'dd-card' },
          h('strong', null, tr('timeline.title')),
          !(live.timeline || []).length
            ? h('p', { className: 'dd-sub' }, tr('timeline.empty'))
            : h('div', { className: 'dd-timeline' },
                ...(live.timeline || []).map(item => h('div', { key: item.id, className: 'dd-tl-item' },
                  h('span', null, `[${item.tier || 'Event'}] ${item.op ? item.op + ' · ' : ''}${item.text || item.label || item.kind}`),
                  h('span', { style: { opacity: 0.65 } }, item.latencyMs != null ? `${item.latencyMs} ms` : ''))))));
    }
