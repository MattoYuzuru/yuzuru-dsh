    // -------------------------------------------------------------------------
    // Native UI Primitives, Hooks, Icons & Declarative `dsh-visual` Renderer
    // -------------------------------------------------------------------------

    function useDismissibleLayer(isOpen, containerRef, onClose) {
      const onCloseRef = useRef(onClose);
      onCloseRef.current = onClose;

      useEffect(() => {
        if (!isOpen || typeof document === 'undefined') return;
        const onPointerOutside = (ev) => {
          const el = containerRef?.current;
          if (!el) return;
          if (ev.target && typeof el.contains === 'function' && el.contains(ev.target)) return;
          onCloseRef.current?.();
        };
        const onKeyDown = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            onCloseRef.current?.(ev);
          }
        };
        document.addEventListener('pointerdown', onPointerOutside, true);
        document.addEventListener('mousedown', onPointerOutside, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
          document.removeEventListener('pointerdown', onPointerOutside, true);
          document.removeEventListener('mousedown', onPointerOutside, true);
          document.removeEventListener('keydown', onKeyDown, true);
        };
      }, [isOpen, containerRef]);
    }

    function DotsGlyph({ size = 16, className = '' } = {}) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 64 64',
        className,
        'aria-hidden': 'true',
        focusable: 'false',
      },
        // Optical-size cut of the whale for monochrome DSH surfaces. Keep in sync with icon.svg.
        h('path', { fill: 'currentColor', fillRule: 'evenodd', d: 'M3 20 Q9 20 14 24 Q16 17 22 12 Q26 16 26 22 C30 16 35 12 42 12 C54 12 62 21 62 34 C62 47 52 54 37 54 C17 54 3 41 3 20 Z M31 33 a4 4 0 1 0 8 0 a4 4 0 1 0 -8 0 Z M45 33 a4 4 0 1 0 8 0 a4 4 0 1 0 -8 0 Z' }));
    }

    function SmallIcon({ kind, size = 14 }) {
      const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      };
      switch (kind) {
        case 'phone':
          return h('svg', common, h('path', { d: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z' }));
        case 'phone-off':
          return h('svg', common, h('path', { d: 'M3.5 15.2c0-3.1 3.8-5.7 8.5-5.7s8.5 2.6 8.5 5.7c0 .9-.7 1.6-1.6 1.6h-2.3c-.8 0-1.5-.6-1.6-1.4l-.3-1.5c-1.8-.5-3.6-.5-5.4 0l-.3 1.5c-.1.8-.8 1.4-1.6 1.4H5.1c-.9 0-1.6-.7-1.6-1.6z' }));
        case 'mic':
          return h('svg', common, h('rect', { x: 9, y: 2, width: 6, height: 11, rx: 3 }), h('path', { d: 'M19 10v2a7 7 0 0 1-14 0v-2' }), h('line', { x1: 12, y1: 19, x2: 12, y2: 22 }));
        case 'mic-off':
          return h('svg', common, h('line', { x1: 2, y1: 2, x2: 22, y2: 22 }), h('path', { d: 'M18.89 13.23A7.12 7.12 0 0 0 19 12v-2' }), h('path', { d: 'M5 10v2a7 7 0 0 0 12 5' }), h('path', { d: 'M15 9.34V5a3 3 0 0 0-5.68-1.33' }), h('path', { d: 'M9 9v3a3 3 0 0 0 5.12 2.12' }), h('line', { x1: 12, y1: 19, x2: 12, y2: 22 }));
        case 'play':
          return h('svg', common, h('polygon', { points: '6 3 20 12 6 21 6 3' }));
        case 'pause':
          return h('svg', common, h('rect', { x: 6, y: 4, width: 4, height: 16 }), h('rect', { x: 14, y: 4, width: 4, height: 16 }));
        case 'stop':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('rect', { x: 9, y: 9, width: 6, height: 6, fill: 'currentColor' }));
        case 'plus':
          return h('svg', common, h('line', { x1: 12, y1: 5, x2: 12, y2: 19 }), h('line', { x1: 5, y1: 12, x2: 19, y2: 12 }));
        case 'close':
          return h('svg', common, h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }), h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }));
        case 'check':
          return h('svg', common, h('polyline', { points: '20 6 9 17 4 12' }));
        case 'shield':
          return h('svg', common, h('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }));
        case 'cloud':
          return h('svg', common, h('path', { d: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z' }));
        case 'refresh':
          return h('svg', common, h('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }), h('path', { d: 'M3 3v5h5' }), h('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }), h('path', { d: 'M16 16h5v5' }));
        case 'inbox':
          return h('svg', common, h('polyline', { points: '22 12 16 12 14 15 10 15 8 12 2 12' }), h('path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }));
        case 'brain':
          return h('svg', common, h('path', { d: 'M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.04Z' }), h('path', { d: 'M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.04Z' }));
        case 'cpu':
          return h('svg', common, h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 2 }), h('rect', { x: 9, y: 9, width: 6, height: 6 }), h('line', { x1: 9, y1: 1, x2: 9, y2: 4 }), h('line', { x1: 15, y1: 1, x2: 15, y2: 4 }), h('line', { x1: 9, y1: 20, x2: 9, y2: 23 }), h('line', { x1: 15, y1: 20, x2: 15, y2: 23 }));
        case 'volume':
          return h('svg', common, h('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }), h('path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07' }), h('path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }));
        case 'minimize':
          return h('svg', common, h('line', { x1: 5, y1: 12, x2: 19, y2: 12 }));
        case 'maximize':
          return h('svg', common, h('polyline', { points: '15 3 21 3 21 9' }), h('polyline', { points: '9 21 3 21 3 15' }), h('line', { x1: 21, y1: 3, x2: 14, y2: 10 }), h('line', { x1: 3, y1: 21, x2: 10, y2: 14 }));
        case 'lock':
          return h('svg', common, h('rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }), h('path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }));
        case 'alert':
          return h('svg', common, h('path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' }), h('line', { x1: 12, y1: 9, x2: 12, y2: 13 }), h('line', { x1: 12, y1: 17, x2: 12.01, y2: 17 }));
        case 'send':
          return h('svg', common, h('line', { x1: 22, y1: 2, x2: 11, y2: 13 }), h('polygon', { points: '22 2 15 22 11 13 2 9 22 2' }));
        case 'sparkles':
          return h('svg', common, h('path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z' }));
        case 'rollback':
          return h('svg', common, h('path', { d: 'M3 7v6h6' }), h('path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }));
        case 'reply':
          return h('svg', common, h('polyline', { points: '9 17 4 12 9 7' }), h('path', { d: 'M20 18v-2a4 4 0 0 0-4-4H4' }));
        case 'chevron':
          return h('svg', common, h('polyline', { points: '6 9 12 15 18 9' }));
        case 'chevron-right':
          return h('svg', common, h('polyline', { points: '9 6 15 12 9 18' }));
        case 'back':
          return h('svg', common, h('polyline', { points: '15 18 9 12 15 6' }));
        case 'sidebar-right':
          return h('svg', common, h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }), h('line', { x1: 15, y1: 3, x2: 15, y2: 21 }));
        case 'more':
          return h('svg', common, h('circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }));
        case 'sliders':
          return h('svg', common, h('line', { x1: 4, y1: 21, x2: 4, y2: 14 }), h('line', { x1: 4, y1: 10, x2: 4, y2: 3 }), h('line', { x1: 12, y1: 21, x2: 12, y2: 12 }), h('line', { x1: 12, y1: 8, x2: 12, y2: 3 }), h('line', { x1: 20, y1: 21, x2: 20, y2: 16 }), h('line', { x1: 20, y1: 12, x2: 20, y2: 3 }), h('line', { x1: 1, y1: 14, x2: 7, y2: 14 }), h('line', { x1: 9, y1: 8, x2: 15, y2: 8 }), h('line', { x1: 17, y1: 16, x2: 23, y2: 16 }));
        case 'search':
          return h('svg', common, h('circle', { cx: 11, cy: 11, r: 7 }), h('line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }));
        case 'arrow-up':
          return h('svg', common, h('line', { x1: 12, y1: 19, x2: 12, y2: 5 }), h('polyline', { points: '5 12 12 5 19 12' }));
        case 'clock':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('polyline', { points: '12 7 12 12 15.5 14' }));
        case 'wrench':
          return h('svg', common, h('path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }));
        case 'activity':
          return h('svg', common, h('polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }));
        case 'file':
          return h('svg', common, h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }), h('polyline', { points: '14 2 14 8 20 8' }));
        case 'message':
          return h('svg', common, h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }));
        case 'paperclip':
          return h('svg', common, h('path', { d: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48' }));
        case 'image':
          return h('svg', common, h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }), h('circle', { cx: 8.5, cy: 8.5, r: 1.5 }), h('polyline', { points: '21 15 16 10 5 21' }));
        case 'info':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('line', { x1: 12, y1: 16, x2: 12, y2: 12 }), h('line', { x1: 12, y1: 8, x2: 12.01, y2: 8 }));
        case 'key':
          return h('svg', common, h('circle', { cx: 7.5, cy: 15.5, r: 4.5 }), h('path', { d: 'm21 2-9.6 9.6' }), h('path', { d: 'm15.5 7.5 3 3L22 7l-3-3' }));
        case 'external':
          return h('svg', common, h('path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }), h('polyline', { points: '15 3 21 3 21 9' }), h('line', { x1: 10, y1: 14, x2: 21, y2: 3 }));
        case 'trash':
          return h('svg', common, h('polyline', { points: '3 6 5 6 21 6' }), h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }), h('path', { d: 'M10 11v6' }), h('path', { d: 'M14 11v6' }), h('path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }));
        case 'compass':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' }));
        case 'pin':
          return h('svg', common, h('line', { x1: 12, y1: 17, x2: 12, y2: 22 }), h('path', { d: 'M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z' }));
        case 'globe':
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M3 12h18' }), h('path', { d: 'M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18' }));
        case 'palette':
          return h('svg', common, h('circle', { cx: 13.5, cy: 6.5, r: 1 }), h('circle', { cx: 17.5, cy: 10.5, r: 1 }), h('circle', { cx: 8.5, cy: 7.5, r: 1 }), h('circle', { cx: 6.5, cy: 12.5, r: 1 }), h('path', { d: 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.12-.29-.29-.44-.65-.44-1.12a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.96 6.01 17.46 2 12 2z' }));
        default:
          return h('svg', common, h('circle', { cx: 12, cy: 12, r: 5 }));
      }
    }

    function Switch({ checked, onChange, disabled = false, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(checked),
        'aria-label': label,
        className: 'dots-switch',
        'data-on': Boolean(checked) ? 'true' : 'false',
        disabled,
        onClick: () => !disabled && onChange?.(!checked),
      }, h('span', { className: 'dots-switch-knob' }));
    }

    function Segmented({ value, options, onChange, label, radio = false }) {
      return h('div', { className: 'dots-seg', role: radio ? 'radiogroup' : 'tablist', 'aria-label': label,
        onKeyDown: radio ? e => dotsMoveBetweenButtons(e, 'button', true) : undefined },
        ...options.map(opt => h('button', {
          key: opt.value,
          title: opt.title,
          type: 'button',
          ...(radio ? { role: 'radio', 'aria-checked': value === opt.value, tabIndex: value === opt.value ? 0 : -1 }
            : { role: 'tab', 'aria-selected': value === opt.value }),
          className: 'dots-seg-btn',
          'data-active': value === opt.value ? 'true' : 'false',
          onClick: () => onChange?.(opt.value),
        }, opt.label)),
      );
    }

    function Badge({ tone = 'neutral', children, title }) {
      return h('span', { className: `dots-badge dots-tone-${tone}`, title }, children);
    }

    function StatusDot({ status = 'active', pulse = false }) {
      const cls = status === 'active'
        ? 'is-active'
        : (status === 'paused' || status === 'draft' ? 'is-paused' : (status === 'error_backoff' ? 'is-error' : ''));
      return h('span', { className: `dots-dot ${cls}${pulse ? ' dots-pulse-dot' : ''}` });
    }

    function EmptyState({ icon = 'sparkles', title, hint }) {
      return h('div', { className: 'dots-empty' },
        h(SmallIcon, { kind: icon, size: 22 }),
        h('div', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, title),
        hint ? h('div', { className: 'dots-hint', style: { maxWidth: 420 } }, hint) : null,
      );
    }

    // -------------------------------------------------------------------------
    // Native Declarative `dsh-visual` Card Renderer
    // -------------------------------------------------------------------------

    function DshVisualBlock({ block, depth = 0, store = null, t = null, botId = null }) {
      if (!block || typeof block !== 'object' || depth > 5) return null;
      const tone = /^[a-z-]+$/.test(block.tone || '') ? ` tone-${block.tone}` : '';

      switch (block.type) {
        case 'vault_request':
          return typeof DotsTrustVaultCard === 'function' && botId && store &&
              typeof block.requestId === 'string' && /^vlt_[0-9a-hjkmnp-tv-z]{26}$/.test(block.requestId)
            ? h(DotsTrustVaultCard, { block: { type: 'vault_request', requestId: block.requestId }, store, t, botId })
            : h('div', { className: 'dots-hint' }, dotsText(t, 'Request unavailable', 'Запрос недоступен'));
        case 'auth_prompt':
          return typeof AuthPromptVisualBlock === 'function'
            ? h(AuthPromptVisualBlock, { block, store, t, botId })
            : h('div', { className: 'dots-visual-card' },
                h('strong', null, block.title || block.domain || 'Authentication required'),
                block.text ? h('div', { className: 'dots-hint' }, block.text) : null);
        case 'heading':
          return h(block.level === 3 ? 'h4' : 'h3', { style: { margin: '4px 0 0', fontSize: block.level === 3 ? 13 : 14 } }, block.text);
        case 'text':
          return h('p', { style: { margin: 0 } }, renderSafeInlineMarkdown(block.text));
        case 'note':
          return h('p', { className: 'dots-hint', style: { margin: 0 } }, renderSafeInlineMarkdown(block.text));
        case 'divider':
          return h('hr', { style: { border: 0, borderTop: '1px solid var(--dsw-alias-border-l1)', margin: '4px 0' } });
        case 'card':
        case 'callout':
          return h('div', { className: `dots-visual-card${tone}` },
            block.title ? h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, block.title) : null,
            block.text ? h('div', null, renderSafeInlineMarkdown(block.text)) : null,
            Array.isArray(block.children)
              ? block.children.map((ch, i) => h(DshVisualBlock, { key: i, block: ch, depth: depth + 1, store, t, botId }))
              : null,
          );
        case 'grid': {
          const cols = Math.max(1, Math.min(4, Number(block.columns) || 2));
          return h('div', {
            className: 'dots-visual-grid',
            style: { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` },
          }, ...(Array.isArray(block.children) ? block.children : []).map((ch, i) => h(DshVisualBlock, { key: i, block: ch, depth: depth + 1, store, t, botId })));
        }
        case 'metrics':
          return h('div', { className: 'dots-visual-metrics' },
            ...(Array.isArray(block.items) ? block.items : []).map((m, i) => h('div', { key: i, className: 'dots-visual-metric' },
              h('div', { className: 'dots-hint' }, m.label),
              h('div', { className: 'dots-visual-metric-val' }, `${m.value ?? ''}${m.unit ? ` ${m.unit}` : ''}`),
              m.caption ? h('div', { className: 'dots-hint' }, m.caption) : null,
            )),
          );
        case 'process':
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            ...(Array.isArray(block.items) ? block.items : []).map((step, i) => h('div', { key: i, className: 'dots-visual-card' },
              h('div', { style: { fontWeight: 600, fontSize: 12 } }, `${block.numbered !== false ? `${i + 1}. ` : ''}${step.title || step.label || ''}`),
              step.text ? h('div', { className: 'dots-hint' }, renderSafeInlineMarkdown(step.text)) : null,
            )),
          );
        case 'bars': {
          const items = Array.isArray(block.items) ? block.items : [];
          const maxVal = Number(block.max) || Math.max(1, ...items.map(it => Number(it.value) || 0));
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            block.title ? h('div', { style: { fontWeight: 600, fontSize: 12 } }, block.title) : null,
            ...items.map((it, i) => {
              const pct = Math.max(0, Math.min(100, ((Number(it.value) || 0) / maxVal) * 100));
              return h('div', { key: i, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11.5 } },
                  h('span', null, it.label),
                  h('span', { className: 'dots-hint' }, it.display ?? String(it.value ?? 0))),
                h('div', { className: 'dots-meter' }, h('div', { className: 'dots-meter-fill', style: { width: `${pct}%` } })),
              );
            }),
          );
        }
        case 'table':
          return h('div', { style: { overflowX: 'auto' } },
            h('table', { className: 'dots-visual-table' },
              Array.isArray(block.columns)
                ? h('thead', null, h('tr', null, ...block.columns.map((c, i) => h('th', { key: i }, String(c)))))
                : null,
              h('tbody', null,
                ...(Array.isArray(block.rows) ? block.rows : []).map((row, ri) =>
                  h('tr', { key: ri }, ...(Array.isArray(row) ? row : []).map((cell, ci) => h('td', { key: ci }, String(cell ?? '')))),
                ),
              ),
            ),
          );
        case 'quote':
          return h('blockquote', {
            style: { margin: 0, paddingLeft: 10, borderLeft: '3px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
          },
            h('div', null, renderSafeInlineMarkdown(block.text)),
            block.by ? h('div', { className: 'dots-hint', style: { marginTop: 3 } }, `— ${block.by}`) : null,
          );
        case 'checklist':
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            block.title ? h('div', { style: { fontWeight: 600, fontSize: 12 } }, block.title) : null,
            ...(Array.isArray(block.items) ? block.items : []).map((item, i) => {
              const obj = typeof item === 'string' ? { text: item, done: false } : item;
              return h('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
                h('span', null, obj.done ? '☑' : '☐'),
                h('span', { style: obj.done ? { textDecoration: 'line-through', opacity: 0.65 } : undefined }, obj.text),
              );
            }),
          );
        default:
          return block.text ? h('div', null, renderSafeInlineMarkdown(block.text)) : null;
      }
    }

    function DshVisualRenderer({ spec, store = null, t = null, botId = null }) {
      if (!spec || typeof spec !== 'object') return null;
      const blocks = Array.isArray(spec.blocks) ? spec.blocks.slice(0, 64) : [];
      return h('div', { className: 'dots-visual' },
        spec.title ? h('h4', { className: 'dots-visual-title' }, spec.title) : null,
        spec.subtitle ? h('p', { className: 'dots-visual-sub' }, spec.subtitle) : null,
        ...blocks.map((b, i) => h(DshVisualBlock, { key: i, block: b, store, t, botId })),
      );
    }

    function MarkdownCodeBlock({ lang, code, t }) {
      const [copyState, setCopyState] = useState('idle');
      const timer = useRef(null);
      useEffect(() => () => clearTimeout(timer.current), []);
      const copyCode = async () => {
        try {
          await navigator.clipboard.writeText(code);
          setCopyState('copied');
        } catch {
          setCopyState('failed');
        }
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopyState('idle'), 1800);
      };
      return h('div', { className: 'dots-md-codewrap' },
        h('div', { className: 'dots-md-codehead' },
          h('span', { className: 'dots-md-codelang' }, lang || dotsText(t, 'Code', 'Код')),
          h('button', { type: 'button', className: 'dots-md-copybtn', 'aria-live': 'polite', onClick: copyCode },
            copyState === 'copied' ? dotsText(t, 'Copied', 'Скопировано')
              : (copyState === 'failed' ? dotsText(t, 'Copy failed', 'Не удалось скопировать') : dotsText(t, 'Copy', 'Скопировать')))),
        h('pre', { className: 'dots-md-pre' }, h('code', null, code)));
    }

    // Settings, saved instructions and notes are pure Markdown. They never
    // activate model-only cards, embedded actions or authentication prompts.
    function SettingsMarkdown({ text, t, inline = false }) {
      if (!text) return null;
      if (inline) return h('span', { className: 'dots-settings-markdown' }, renderSafeInlineMarkdown(text));
      return h('div', { className: 'dots-settings-markdown' }, renderMarkdownBlockTree(text, 'setting', t));
    }

    /**
     * Full XSS-safe React Markdown + GFM Tables renderer (zero dangerouslySetInnerHTML).
     * Supports GFM tables with alignment, fenced code blocks with copy, headings,
     * blockquotes, horizontal rules, unordered/ordered/task lists, and inline styles/links.
     */
    function renderMarkdownBlockTree(markdown, keyPrefix = 'md', t = null) {
      const raw = String(markdown ?? '').replace(/\r\n?/g, '\n');
      if (!raw.trim()) return null;

      const lines = raw.split('\n');
      const blocks = [];
      let i = 0;
      let blockIdx = 0;

      while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) {
          i += 1;
          continue;
        }

        // Fenced code block (```lang ... ```)
        const fence = markdownFence(trimmed);
        if (fence) {
          const lang = fence[2].trim().split(/\s+/)[0] || '';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !closesMarkdownFence(lines[i], fence[1])) {
            codeLines.push(lines[i]);
            i += 1;
          }
          if (i < lines.length) i += 1;
          blocks.push(h(MarkdownCodeBlock, { key: `${keyPrefix}-code-${blockIdx++}`, lang, t, code: codeLines.join('\n') }));
          continue;
        }

        // Horizontal rule
        if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
          blocks.push(h('hr', { key: `${keyPrefix}-hr-${blockIdx++}`, className: 'dots-md-hr' }));
          i += 1;
          continue;
        }

        // GFM Table
        if (isMdTableStart(lines, i)) {
          const curIdx = blockIdx++;
          const headerCells = splitMdTableRow(lines[i]);
          const aligns = parseMdTableAlignments(lines[i + 1]);
          i += 2;
          const bodyRows = [];
          while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
            bodyRows.push(splitMdTableRow(lines[i]));
            i += 1;
          }
          const colCount = headerCells.length;
          if (colCount !== aligns.length || colCount * (bodyRows.length + 1) > 5000) {
            blocks.push(h('pre', { key: keyPrefix + '-raw-' + curIdx, className: 'dots-md-pre' },
              lines.slice(i - bodyRows.length - 2, i).join('\n')));
            continue;
          }
          blocks.push(
            h('div', { key: `${keyPrefix}-tbl-${curIdx}`, className: 'dots-md-table-wrap' },
              h('table', { className: 'dots-md-table' },
                h('thead', null,
                  h('tr', null,
                    ...Array.from({ length: colCount }, (_, ci) =>
                      h('th', {
                        key: `th-${ci}`,
                        style: aligns[ci] && aligns[ci] !== 'left' ? { textAlign: aligns[ci] } : undefined,
                      }, renderSafeInlineMarkdown(headerCells[ci] ?? '', `${keyPrefix}-th-${curIdx}-${ci}`))))),
                h('tbody', null,
                  ...bodyRows.map((row, ri) =>
                    h('tr', { key: `tr-${ri}` },
                      ...Array.from({ length: colCount }, (_, ci) =>
                        h('td', {
                          key: `td-${ri}-${ci}`,
                          style: aligns[ci] && aligns[ci] !== 'left' ? { textAlign: aligns[ci] } : undefined,
                        }, renderSafeInlineMarkdown(row[ci] ?? '', `${keyPrefix}-td-${curIdx}-${ri}-${ci}`)))))))),
          );
          continue;
        }

        // Blockquote
        if (trimmed.startsWith('>')) {
          const curIdx = blockIdx++;
          const qLines = [];
          while (i < lines.length && lines[i].trim().startsWith('>')) {
            qLines.push(lines[i].trim().replace(/^>\s?/, ''));
            i += 1;
          }
          blocks.push(
            h('blockquote', { key: `${keyPrefix}-q-${curIdx}`, className: 'dots-md-quote' },
              ...qLines.map((ql, qi) => h('div', { key: qi }, renderSafeInlineMarkdown(ql, `${keyPrefix}-ql-${curIdx}-${qi}`)))),
          );
          continue;
        }

        // Headings (`#`..`######`)
        const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          const lvl = headingMatch[1].length;
          const cls = lvl <= 2 ? 'dots-md-h2' : 'dots-md-h3';
          blocks.push(
            h('div', { key: `${keyPrefix}-h-${blockIdx++}`, className: cls, role: 'heading', 'aria-level': lvl },
              renderSafeInlineMarkdown(headingMatch[2].trim(), `${keyPrefix}-hi-${blockIdx}`)),
          );
          i += 1;
          continue;
        }

        // Unordered / Task list (`- `, `* `, `• `, `- [x] `)
        if (/^[-*•]\s+/.test(trimmed)) {
          const curIdx = blockIdx++;
          const items = [];
          while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
            const rawItem = lines[i].trim().replace(/^[-*•]\s+/, '');
            const checkMatch = /^\[(x|X| )\]\s+(.*)$/.exec(rawItem);
            if (checkMatch) {
              const checked = checkMatch[1].toLowerCase() === 'x';
              items.push(h('li', { key: items.length, className: 'dots-md-task' },
                h('span', { className: 'dots-md-check', 'aria-hidden': 'true' }, checked ? '☑' : '☐'),
                h('span', { style: checked ? { textDecoration: 'line-through', opacity: 0.7 } : undefined },
                  renderSafeInlineMarkdown(checkMatch[2], `${keyPrefix}-ul-${curIdx}-${items.length}`))));
            } else {
              items.push(h('li', { key: items.length },
                renderSafeInlineMarkdown(rawItem, `${keyPrefix}-ul-${curIdx}-${items.length}`)));
            }
            i += 1;
          }
          blocks.push(h('ul', { key: `${keyPrefix}-ul-${curIdx}`, className: 'dots-md-list' }, ...items));
          continue;
        }

        // Ordered list (`1. `, `1) `)
        if (/^\d+[.)]\s+/.test(trimmed)) {
          const curIdx = blockIdx++;
          const items = [];
          while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
            const rawItem = lines[i].trim().replace(/^\d+[.)]\s+/, '');
            items.push(h('li', { key: items.length },
              renderSafeInlineMarkdown(rawItem, `${keyPrefix}-ol-${curIdx}-${items.length}`)));
            i += 1;
          }
          blocks.push(h('ol', { key: `${keyPrefix}-ol-${curIdx}`, className: 'dots-md-list', start: Number.parseInt(trimmed, 10) }, ...items));
          continue;
        }

        // Paragraph (group consecutive plain lines until blank or structural block)
        const curIdx = blockIdx++;
        const paraLines = [];
        while (
          i < lines.length
          && lines[i].trim()
          && !markdownFence(lines[i])
          && !lines[i].trim().startsWith('>')
          && !/^(?:---+|\*\*\*+|___+)$/.test(lines[i].trim())
          && !isMdTableStart(lines, i)
          && !/^(#{1,6})\s+/.test(lines[i].trim())
          && !/^[-*•]\s+/.test(lines[i].trim())
          && !/^\d+[.)]\s+/.test(lines[i].trim())
        ) {
          paraLines.push(lines[i].trim());
          i += 1;
        }
        blocks.push(
          h('p', { key: `${keyPrefix}-p-${curIdx}`, className: 'dots-md-p' },
            ...paraLines.flatMap((pl, pi) => (pi > 0 ? [h('br', { key: `br-${pi}` }), ...renderSafeInlineMarkdown(pl, `${keyPrefix}-pl-${curIdx}-${pi}`)] : renderSafeInlineMarkdown(pl, `${keyPrefix}-pl-${curIdx}-${pi}`)))),
        );
      }

      return h('div', { className: 'dots-md' }, ...blocks);
    }

    function RichMarkdownWithVisuals({ text, store = null, t = null, botId = null }) {
      const segments = useMemo(() => extractDshVisualBlocks(text), [text]);
      if (segments.length === 0) return null;
      return h('div', { className: 'dots-md-root' },
        ...segments.map((seg, idx) => {
          if (seg.kind === 'visual') {
            return h(DshVisualRenderer, { key: idx, spec: seg.spec, store, t, botId });
          }
          return h(Fragment, { key: idx }, renderMarkdownBlockTree(seg.text, `seg-${idx}`, t));
        }),
      );
    }

    // Reuse existing Markdown on incremental arrivals as well. Controls inside
    // visual blocks subscribe to their own state independently of the text.
    const ChatAnswer = React.memo?.(RichMarkdownWithVisuals) ?? RichMarkdownWithVisuals;
    const ChatQuestion = React.memo?.(SettingsMarkdown) ?? SettingsMarkdown;
