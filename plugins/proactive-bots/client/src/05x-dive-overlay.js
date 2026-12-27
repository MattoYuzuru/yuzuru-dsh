    // -------------------------------------------------------------------------
    // Cross-Platform DeepDive Command Capsule & Rich Screen Drawing Overlay
    // -------------------------------------------------------------------------

    const DIVE_OVERLAY_PREF_KEY = 'dsh.dots.diveOverlayPref.v1';
    const DIVE_OVERLAY_COLORS = Object.freeze([
      '#2563eb',
      '#ef4444',
      '#10b981',
      '#f59e0b',
      '#a855f7',
      '#ec4899',
      '#06b6d4',
      '#f8fafc',
    ]);
    const DIVE_OVERLAY_LAYERS = Object.freeze([
      'spotlight_backdrop',
      'below_hud',
      'above_content',
      'hud_top',
    ]);
    const DIVE_OVERLAY_LAYER_Z = Object.freeze({
      spotlight_backdrop: 1190,
      below_hud: 1210,
      above_content: 1228,
      hud_top: 1240,
    });
    const DIVE_OVERLAY_TOOLS = Object.freeze([
      'pen',
      'highlighter',
      'arrow',
      'circle',
      'box',
      'callout',
      'spotlight',
      'eraser',
    ]);
    const DIVE_AUTONOMOUS_MODES = Object.freeze([
      'guide',
      'dry_run',
      'co_pilot',
      'autonomous_drive',
    ]);
    const DIVE_TERMINAL_AUTO_STATUSES = new Set([
      'idle',
      'completed',
      'stopped',
      'rejected',
      'failed',
      'yielded',
    ]);

    function diveOverlayIsDefaultServerPos(pos) {
      return Boolean(pos && Number(pos.x) === 24 && Number(pos.y) === 24 && (pos.quadrant === 'top-center' || !pos.quadrant));
    }

    function diveOverlayReconcilePrimitives(incoming, prevList) {
      if (!Array.isArray(incoming)) return prevList;
      const prevById = new Map((prevList || []).map(p => [p?.id, p]));
      return incoming.map(p => {
        if (!p || !p.id || p.text !== undefined) return p;
        const prev = prevById.get(p.id);
        return prev?.text !== undefined ? { ...p, text: prev.text } : p;
      });
    }

    function diveOverlayIsNormalizedAnchor(a, prim) {
      if (!a || typeof a !== 'object') return false;
      if (prim?.normalized === false || a.normalized === false) return false;
      if (prim?.normalized === true || a.normalized === true) return true;
      const vals = [a.x, a.y, a.w, a.h].filter(v => v !== undefined);
      return vals.length > 0 && vals.every(v => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1);
    }

    function diveOverlayResolveAnchor(a, prim, viewport = diveOverlayViewport()) {
      if (!a || typeof a !== 'object') return { x: 0, y: 0, w: 0, h: 0 };
      const norm = diveOverlayIsNormalizedAnchor(a, prim);
      const scaleX = norm ? viewport.width : 1;
      const scaleY = norm ? viewport.height : 1;
      const rawX = (Number(a.x) || 0) * scaleX;
      const rawY = (Number(a.y) || 0) * scaleY;
      const rawW = (Number(a.w) || 0) * scaleX;
      const rawH = (Number(a.h) || 0) * scaleY;
      return {
        x: rawW < 0 ? rawX + rawW : rawX,
        y: rawH < 0 ? rawY + rawH : rawY,
        w: Math.abs(rawW),
        h: Math.abs(rawH),
      };
    }

    function diveOverlayResolvePoints(points, prim, viewport = diveOverlayViewport()) {
      if (!Array.isArray(points) || points.length === 0) return [];
      const norm = prim?.normalized !== false && (
        prim?.normalized === true ||
        points.every(pt => pt && Number.isFinite(Number(pt.x)) && Number(pt.x) >= 0 && Number(pt.x) <= 1 &&
          Number.isFinite(Number(pt.y)) && Number(pt.y) >= 0 && Number(pt.y) <= 1)
      );
      if (!norm) return points;
      return points.map(pt => ({ x: Number(pt.x) * viewport.width, y: Number(pt.y) * viewport.height }));
    }

    function diveOverlayL(t, key, enFallback, ruFallback) {
      if (typeof t === 'function') {
        const translated = t(key);
        if (translated && translated !== key) return translated;
      }
      return dotsText(t, enFallback, ruFallback);
    }

    function diveOverlayViewport() {
      const w = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 1024;
      const hgt = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 768;
      return { width: Math.max(320, w), height: Math.max(240, hgt) };
    }

    function diveOverlayQuadrant(x, y, capsuleW, capsuleH, viewport) {
      const cx = x + capsuleW / 2;
      const cy = y + capsuleH / 2;
      const horiz = cx < viewport.width / 2 ? 'left' : 'right';
      const vert = cy < viewport.height / 2 ? 'top' : 'bottom';
      return `${vert}-${horiz}`;
    }

    function diveOverlayClampPosition(pos, capsuleW = 304, capsuleH = 120, viewport = diveOverlayViewport()) {
      const margin = 8;
      const maxX = Math.max(margin, viewport.width - capsuleW - margin);
      const maxY = Math.max(margin, viewport.height - capsuleH - margin);
      const rawX = Number.isFinite(Number(pos?.x)) ? Number(pos.x) : maxX;
      const rawY = Number.isFinite(Number(pos?.y)) ? Number(pos.y) : margin + 12;
      const x = Math.round(Math.max(margin, Math.min(maxX, rawX)));
      const y = Math.round(Math.max(margin, Math.min(maxY, rawY)));
      const quadrant = diveOverlayQuadrant(x, y, capsuleW, capsuleH, viewport);
      return { x, y, quadrant };
    }

    function diveOverlayReadPref() {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const raw = window.localStorage.getItem(DIVE_OVERLAY_PREF_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
              return {
                mode: parsed.mode === 'compact' ? 'compact' : 'normal',
                x: Number.isFinite(Number(parsed.x)) ? Number(parsed.x) : null,
                y: Number.isFinite(Number(parsed.y)) ? Number(parsed.y) : null,
                quadrant: typeof parsed.quadrant === 'string' ? parsed.quadrant : 'top-right',
              };
            }
          }
        }
      } catch {}
      return { mode: 'normal', x: null, y: null, quadrant: 'top-right' };
    }

    function diveOverlayWritePref(pref) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(DIVE_OVERLAY_PREF_KEY, JSON.stringify({
            mode: pref.mode === 'compact' ? 'compact' : 'normal',
            x: Math.round(Number(pref.x) || 0),
            y: Math.round(Number(pref.y) || 0),
            quadrant: pref.quadrant || 'top-right',
          }));
        }
      } catch {}
    }

    function diveOverlayBuildPath(points) {
      if (!Array.isArray(points) || points.length === 0) return '';
      return points
        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${Math.round(pt.x * 10) / 10} ${Math.round(pt.y * 10) / 10}`)
        .join(' ');
    }

    function diveOverlayHitTest(primitive, x, y, tolerance = 14, viewport = diveOverlayViewport()) {
      if (!primitive) return false;
      if (Array.isArray(primitive.points) && primitive.points.length > 0) {
        const pts = diveOverlayResolvePoints(primitive.points, primitive, viewport);
        return pts.some(pt => Math.hypot((pt.x || 0) - x, (pt.y || 0) - y) <= tolerance);
      }
      const a = primitive.anchor;
      if (!a) return false;
      const resolved = diveOverlayResolveAnchor(a, primitive, viewport);
      if (resolved.w > 0 || resolved.h > 0) {
        return x >= resolved.x - tolerance && x <= resolved.x + resolved.w + tolerance &&
          y >= resolved.y - tolerance && y <= resolved.y + resolved.h + tolerance;
      }
      return Math.hypot(resolved.x - x, resolved.y - y) <= tolerance + 12;
    }

    function diveOverlayRenderPrimitive(prim, idx, viewport = diveOverlayViewport()) {
      if (!prim || !prim.type) return null;
      const id = prim.id || `prim_${idx}`;
      const style = prim.style || {};
      const color = style.color || '#2563eb';
      const strokeWidth = Math.max(1, Math.min(24, Number(style.strokeWidth) || 3));
      const opacity = style.opacity != null ? Number(style.opacity) : (prim.type === 'highlighter' ? 0.36 : 0.94);
      const dash = style.variant === 'dashed' ? `${strokeWidth * 2.5} ${strokeWidth * 1.6}` : undefined;
      const resolved = prim.anchor ? diveOverlayResolveAnchor(prim.anchor, prim, viewport) : { x: 0, y: 0, w: 0, h: 0 };

      if (prim.type === 'pen' || prim.type === 'highlighter') {
        const d = diveOverlayBuildPath(diveOverlayResolvePoints(prim.points, prim, viewport));
        if (!d) return null;
        return h('path', {
          key: id,
          d,
          fill: 'none',
          stroke: color,
          strokeWidth: prim.type === 'highlighter' ? Math.max(10, strokeWidth * 3) : strokeWidth,
          strokeOpacity: opacity,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          strokeDasharray: dash,
        });
      }

      if (prim.type === 'arrow') {
        const pts = diveOverlayResolvePoints(prim.points, prim, viewport);
        const x1 = pts[0]?.x ?? resolved.x;
        const y1 = pts[0]?.y ?? resolved.y;
        const x2 = pts[pts.length - 1]?.x ?? (x1 + (resolved.w || 40));
        const y2 = pts[pts.length - 1]?.y ?? (y1 + resolved.h);
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = Math.max(10, strokeWidth * 3.2);
        const hx1 = x2 - head * Math.cos(angle - Math.PI / 6);
        const hy1 = y2 - head * Math.sin(angle - Math.PI / 6);
        const hx2 = x2 - head * Math.cos(angle + Math.PI / 6);
        const hy2 = y2 - head * Math.sin(angle + Math.PI / 6);
        return h('g', { key: id, opacity },
          h('line', {
            x1, y1, x2, y2,
            stroke: color, strokeWidth, strokeLinecap: 'round', strokeDasharray: dash,
          }),
          h('polyline', {
            points: `${hx1},${hy1} ${x2},${y2} ${hx2},${hy2}`,
            fill: 'none', stroke: color, strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round',
          }));
      }

      if (prim.type === 'circle') {
        const rx = Math.max(6, resolved.w / 2);
        const ry = Math.max(6, resolved.h / 2);
        const cx = resolved.x + resolved.w / 2;
        const cy = resolved.y + resolved.h / 2;
        return h('ellipse', {
          key: id, cx, cy, rx, ry,
          fill: color, fillOpacity: 0.08,
          stroke: color, strokeWidth, strokeOpacity: opacity, strokeDasharray: dash,
        });
      }

      if (prim.type === 'box') {
        const w = Math.max(8, resolved.w);
        const hgt = Math.max(8, resolved.h);
        return h('rect', {
          key: id, x: resolved.x, y: resolved.y, width: w, height: hgt, rx: 6,
          fill: color, fillOpacity: 0.08,
          stroke: color, strokeWidth, strokeOpacity: opacity, strokeDasharray: dash,
        });
      }

      if (prim.type === 'callout') {
        const x = resolved.x;
        const y = resolved.y;
        const text = String(prim.text || '•').slice(0, 80);
        const boxW = Math.max(64, Math.min(260, text.length * 7.4 + 22));
        return h('g', { key: id, opacity },
          h('rect', {
            x, y, width: boxW, height: 28, rx: 8,
            fill: color, fillOpacity: 0.92,
            stroke: '#ffffff', strokeWidth: 1.5,
          }),
          h('text', {
            x: x + 10, y: y + 18,
            fill: '#ffffff', fontSize: 12, fontWeight: 600,
          }, text));
      }

      if (prim.type === 'spotlight') {
        const cx = resolved.x + resolved.w / 2;
        const cy = resolved.y + resolved.h / 2;
        const rx = Math.max(24, resolved.w / 2);
        const ry = Math.max(24, resolved.h / 2);
        const maskId = `dive-spot-${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}`;
        return h('g', { key: id },
          h('defs', null,
            h('mask', { id: maskId },
              h('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: '#ffffff' }),
              h('ellipse', { cx, cy, rx, ry, fill: '#000000' }))),
          h('rect', {
            x: 0, y: 0, width: '100%', height: '100%',
            fill: 'rgba(6, 10, 20, 0.42)', mask: `url(#${maskId})`,
          }),
          h('ellipse', {
            cx, cy, rx, ry,
            fill: 'none', stroke: color, strokeWidth: Math.max(2, strokeWidth), strokeOpacity: 0.92,
          }));
      }

      return null;
    }

    function DotsDiveDrawSurface({
      primitives,
      draftPrimitive,
      activeLayer,
      clickThrough,
      drawActive,
      viewport,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      t,
    }) {
      const canInteract = Boolean(drawActive && !clickThrough);
      const allPrimitives = draftPrimitive ? [...primitives, draftPrimitive] : primitives;

      return h(Fragment, null,
        ...DIVE_OVERLAY_LAYERS.map(layer => {
          const layerPrims = allPrimitives.filter(p => (p?.layerDepth || 'above_content') === layer);
          const isInteractiveLayer = canInteract && layer === activeLayer;
          if (!layerPrims.length && !isInteractiveLayer) return null;
          return h('svg', {
            key: layer,
            className: `dots-dive-draw-surface${isInteractiveLayer ? ' is-drawing' : ' is-click-through'}`,
            'data-layer': layer,
            'data-click-through': String(!isInteractiveLayer),
            role: isInteractiveLayer ? 'application' : undefined,
            'aria-label': isInteractiveLayer
              ? diveOverlayL(t, 'overlay.canvasLabel', 'DeepDive screen annotation canvas', 'Холст пометок DeepDive')
              : undefined,
            'aria-hidden': isInteractiveLayer ? undefined : 'true',
            width: viewport.width,
            height: viewport.height,
            viewBox: `0 0 ${viewport.width} ${viewport.height}`,
            style: {
              position: 'fixed',
              inset: 0,
              width: '100vw',
              height: '100vh',
              zIndex: DIVE_OVERLAY_LAYER_Z[layer] || 1228,
              pointerEvents: isInteractiveLayer ? 'auto' : 'none',
              touchAction: isInteractiveLayer ? 'none' : undefined,
            },
            onPointerDown: isInteractiveLayer ? onPointerDown : undefined,
            onPointerMove: isInteractiveLayer ? onPointerMove : undefined,
            onPointerUp: isInteractiveLayer ? onPointerUp : undefined,
            onPointerCancel: isInteractiveLayer ? onPointerUp : undefined,
          }, ...layerPrims.map((prim, idx) => diveOverlayRenderPrimitive(prim, idx, viewport)));
        }));
    }

    function DotsDiveOverlay({ store, t }) {
      const snap = useStore(store);
      t = resolveDotsTranslator ? resolveDotsTranslator(store, t) : t;
      const l = (key, enFallback, ruFallback) => diveOverlayL(t, key, enFallback, ruFallback);

      const dive = snap.dive || {};
      const session = dive.session || null;
      const autonomous = dive.autonomous || null;
      const serverOverlay = dive.overlay || {};
      const serverPrimitives = Array.isArray(serverOverlay.primitives) ? serverOverlay.primitives : [];

      const hasActiveSession = Boolean(session && ['starting', 'picking', 'recording', 'paused', 'review'].includes(session.phase));
      const hasActiveAuto = Boolean(autonomous && !DIVE_TERMINAL_AUTO_STATUSES.has(autonomous.status));
      const primSig = serverPrimitives.map(p => p?.id || '').join(',');

      const bots = (snap.bots || []).filter(b => b.status !== 'archived');
      const activeBot = bots.find(b => b.id === (session?.botId || autonomous?.botId || snap.selectedBotId))
        ?? bots.find(b => b.status === 'active')
        ?? bots[0]
        ?? null;
      const botId = session?.botId || autonomous?.botId || activeBot?.id || PRIME_BOT_ID;

      const [pref, setPref] = useState(() => diveOverlayReadPref());
      const [dismissedPrimSig, setDismissedPrimSig] = useState(null);
      const [dragging, setDragging] = useState(false);
      const [localPos, setLocalPos] = useState(() => (
        pref.x !== null && pref.y !== null
          ? { x: pref.x, y: pref.y, quadrant: pref.quadrant }
          : (serverOverlay.position || null)
      ));
      const [viewport, setViewport] = useState(() => diveOverlayViewport());
      const [capsuleSize, setCapsuleSize] = useState({ width: 320, height: 140 });
      const [capsuleMode, setCapsuleMode] = useState(() => serverOverlay.capsuleMode || pref.mode || 'normal');
      const [expandedActions, setExpandedActions] = useState(() => Boolean(serverOverlay.expandedActions));
      const [drawOpen, setDrawOpen] = useState(false);
      const [clickThrough, setClickThrough] = useState(() => Boolean(serverOverlay.clickThrough));
      const [activeLayer, setActiveLayer] = useState(() => serverOverlay.activeLayer || 'above_content');
      const [paletteColor, setPaletteColor] = useState(() => serverOverlay.paletteColor || DIVE_OVERLAY_COLORS[0]);
      const [tool, setTool] = useState('pen');
      const [strokeWidth, setStrokeWidth] = useState(3);
      const [calloutText, setCalloutText] = useState('');
      const [localPrimitives, setLocalPrimitives] = useState(serverPrimitives);
      const [redoStack, setRedoStack] = useState([]);
      const [draftPrimitive, setDraftPrimitive] = useState(null);

      // Autonomous & content interaction controls
      const [autoMode, setAutoMode] = useState(() => autonomous?.mode || 'guide');
      const [autoGoal, setAutoGoal] = useState('');
      const [autoConsent, setAutoConsent] = useState(false);
      const [contentOpen, setContentOpen] = useState(false);
      const [contentPrompt, setContentPrompt] = useState('');
      const [contentCloud, setContentCloud] = useState(false);
      const [contentResult, setContentResult] = useState(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [elapsedSec, setElapsedSec] = useState(0);

      const capsuleRef = useRef(null);
      const dragRef = useRef(null);
      const drawStrokeRef = useRef(null);
      const seqRef = useRef(0);
      const hasLocalPosRef = useRef(pref.x !== null && pref.y !== null);
      const lastServerPosKeyRef = useRef(serverOverlay.position
        ? `${serverOverlay.position.x},${serverOverlay.position.y},${serverOverlay.position.quadrant || ''}`
        : '');
      const overlayStateRef = useRef({
        capsuleMode,
        expandedActions,
        clickThrough,
        activeLayer,
        paletteColor,
      });
      overlayStateRef.current = {
        capsuleMode,
        expandedActions,
        clickThrough,
        activeLayer,
        paletteColor,
      };

      const visible = Boolean(dive.overlayOpen || hasActiveSession || hasActiveAuto || (serverPrimitives.length > 0 && dismissedPrimSig !== primSig));

      useEffect(() => {
        if (dive.overlayOpen || hasActiveSession || hasActiveAuto || (primSig && dismissedPrimSig && primSig !== dismissedPrimSig)) {
          if (dismissedPrimSig !== null) setDismissedPrimSig(null);
        }
      }, [dive.overlayOpen, hasActiveSession, hasActiveAuto, primSig, dismissedPrimSig]);

      // Sync from incoming `dive/overlay` frames or GET responses
      useEffect(() => {
        if (serverOverlay.capsuleMode && (serverOverlay.capsuleMode === 'normal' || serverOverlay.capsuleMode === 'compact')) {
          setCapsuleMode(serverOverlay.capsuleMode);
        }
        if (typeof serverOverlay.expandedActions === 'boolean') setExpandedActions(serverOverlay.expandedActions);
        if (typeof serverOverlay.clickThrough === 'boolean') setClickThrough(serverOverlay.clickThrough);
        if (serverOverlay.activeLayer && DIVE_OVERLAY_LAYERS.includes(serverOverlay.activeLayer)) {
          setActiveLayer(serverOverlay.activeLayer);
        }
        if (serverOverlay.paletteColor) setPaletteColor(serverOverlay.paletteColor);
        if (Array.isArray(serverOverlay.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(serverOverlay.primitives, prev));
        }
      }, [
        serverOverlay.capsuleMode,
        serverOverlay.expandedActions,
        serverOverlay.clickThrough,
        serverOverlay.activeLayer,
        serverOverlay.paletteColor,
        serverOverlay.primitives,
      ]);

      useEffect(() => {
        const p = serverOverlay.position;
        if (!p || dragRef.current) return;
        const key = `${p.x},${p.y},${p.quadrant || ''}`;
        if (key === lastServerPosKeyRef.current) return;
        lastServerPosKeyRef.current = key;
        if (hasLocalPosRef.current && diveOverlayIsDefaultServerPos(p)) return;
        setLocalPos(p);
      }, [serverOverlay.position]);

      useEffect(() => {
        if (autonomous?.mode && DIVE_AUTONOMOUS_MODES.includes(autonomous.mode)) {
          setAutoMode(autonomous.mode);
        }
      }, [autonomous?.mode]);

      // Track viewport & capsule dimensions with ResizeObserver + window resize
      useEffect(() => {
        const updateViewport = () => setViewport(diveOverlayViewport());
        updateViewport();
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', updateViewport);
        }
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', updateViewport);
          }
        };
      }, []);

      useEffect(() => {
        const el = capsuleRef.current;
        if (!el || typeof ResizeObserver !== 'function') return;
        const ro = new ResizeObserver(entries => {
          const rect = entries[0]?.contentRect;
          if (!rect || (!rect.width && !rect.height)) return;
          setCapsuleSize(prev => (
            Math.abs(prev.width - rect.width) < 2 && Math.abs(prev.height - rect.height) < 2
              ? prev
              : { width: Math.ceil(rect.width), height: Math.ceil(rect.height) }
          ));
        });
        ro.observe(el);
        return () => ro.disconnect();
      }, [visible, capsuleMode, expandedActions, drawOpen]);

      // Live timer while recording or autonomous run is active
      useEffect(() => {
        const startedAt = session?.startedAt || (hasActiveAuto ? Date.now() : null);
        if (!visible || (!hasActiveSession && !hasActiveAuto) || !startedAt) {
          setElapsedSec(0);
          return;
        }
        const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
        tick();
        const tid = setInterval(tick, 1000);
        return () => clearInterval(tid);
      }, [visible, hasActiveSession, hasActiveAuto, session?.startedAt]);

      const clampedPos = useMemo(() => {
        const raw = dragging ? localPos : (localPos || serverOverlay.position || (pref.x !== null && pref.y !== null ? pref : null));
        return diveOverlayClampPosition(raw, capsuleSize.width, capsuleSize.height, viewport);
      }, [dragging, localPos, serverOverlay.position, pref, capsuleSize.width, capsuleSize.height, viewport]);

      const sendDive = async (body) => {
        setError('');
        try {
          if (typeof store?.postDive === 'function') return await store.postDive({ botId, ...body });
          return await store.api(API.DIVE || '/api/proactive-bots/dive', { method: 'POST', body: { botId, ...body } });
        } catch (err) {
          setError(err?.message || l('dive.errUnavailable', 'DeepDive is unavailable.', 'DeepDive недоступен.'));
          return null;
        }
      };

      const configureOverlay = async (patch) => {
        const curOv = overlayStateRef.current;
        const nextMode = patch.capsuleMode ?? curOv.capsuleMode;
        const nextPos = patch.position
          ? diveOverlayClampPosition(patch.position, capsuleSize.width, capsuleSize.height, viewport)
          : clampedPos;
        const nextExpanded = patch.expandedActions ?? curOv.expandedActions;
        const nextClickThrough = patch.clickThrough ?? curOv.clickThrough;
        const nextLayer = patch.activeLayer ?? curOv.activeLayer;
        const nextColor = patch.paletteColor ?? curOv.paletteColor;
        overlayStateRef.current = {
          capsuleMode: nextMode,
          expandedActions: nextExpanded,
          clickThrough: nextClickThrough,
          activeLayer: nextLayer,
          paletteColor: nextColor,
        };

        const nextPref = { mode: nextMode, x: nextPos.x, y: nextPos.y, quadrant: nextPos.quadrant };
        setPref(nextPref);
        diveOverlayWritePref(nextPref);

        await sendDive({
          action: 'overlay.configure',
          capsuleMode: nextMode,
          position: nextPos,
          expandedActions: nextExpanded,
          clickThrough: nextClickThrough,
          activeLayer: nextLayer,
          paletteColor: nextColor,
        });
      };

      // Dragging with pointer capture & viewport clamping
      const onDragStart = (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault?.();
        try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
        hasLocalPosRef.current = true;
        setDragging(true);
        dragRef.current = {
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          originX: clampedPos.x,
          originY: clampedPos.y,
        };
      };

      const onDragMove = (e) => {
        const drag = dragRef.current;
        if (!drag || (drag.pointerId !== undefined && e.pointerId !== drag.pointerId)) return;
        const next = diveOverlayClampPosition(
          { x: drag.originX + (e.clientX - drag.startClientX), y: drag.originY + (e.clientY - drag.startClientY) },
          capsuleSize.width,
          capsuleSize.height,
          viewport,
        );
        setLocalPos(next);
        setPref(prev => ({ ...prev, x: next.x, y: next.y, quadrant: next.quadrant }));
      };

      const onDragEnd = (e) => {
        const drag = dragRef.current;
        if (!drag || (drag.pointerId !== undefined && e.pointerId !== drag.pointerId)) return;
        dragRef.current = null;
        setDragging(false);
        try { e.currentTarget?.releasePointerCapture?.(e.pointerId); } catch {}
        const finalPos = diveOverlayClampPosition(
          { x: drag.originX + (e.clientX - drag.startClientX), y: drag.originY + (e.clientY - drag.startClientY) },
          capsuleSize.width,
          capsuleSize.height,
          viewport,
        );
        setLocalPos(finalPos);
        void configureOverlay({ position: finalPos });
      };

      // Drawing pointer handlers
      const toCanvasPoint = (e) => {
        const rect = e.currentTarget?.getBoundingClientRect?.();
        if (rect && rect.width > 0) {
          return { x: Math.round(e.clientX - rect.left), y: Math.round(e.clientY - rect.top) };
        }
        return { x: Math.round(e.clientX || 0), y: Math.round(e.clientY || 0) };
      };

      const commitPrimitive = async (rawPrim) => {
        let prim = rawPrim;
        if (prim?.anchor && (Number(prim.anchor.w) < 0 || Number(prim.anchor.h) < 0)) {
          const a = prim.anchor;
          const rw = Number(a.w) || 0;
          const rh = Number(a.h) || 0;
          prim = {
            ...prim,
            anchor: {
              ...a,
              x: (Number(a.x) || 0) + (rw < 0 ? rw : 0),
              y: (Number(a.y) || 0) + (rh < 0 ? rh : 0),
              w: Math.abs(rw),
              h: Math.abs(rh),
            },
          };
        }
        setLocalPrimitives(prev => [...prev.filter(p => p.id !== prim.id), prim]);
        setRedoStack([]);
        const res = await sendDive({
          action: 'overlay.draw',
          op: 'upsert',
          layerDepth: prim.layerDepth || activeLayer,
          style: prim.style,
          primitive: prim,
        });
        if (Array.isArray(res?.overlay?.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(res.overlay.primitives, prev));
        }
      };

      const erasePrimitive = async (primId) => {
        if (!primId) return;
        setLocalPrimitives(prev => prev.filter(p => p.id !== primId));
        const res = await sendDive({
          action: 'overlay.draw',
          op: 'erase',
          primitive: { id: primId },
        });
        if (Array.isArray(res?.overlay?.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(res.overlay.primitives, prev));
        }
      };

      const onDrawDown = (e) => {
        if (!drawOpen || clickThrough) return;
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault?.();
        try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
        const pt = toCanvasPoint(e);
        if (tool === 'eraser') {
          const hit = [...localPrimitives].reverse().find(p => diveOverlayHitTest(p, pt.x, pt.y, 14, viewport));
          if (hit) void erasePrimitive(hit.id);
          drawStrokeRef.current = { pointerId: e.pointerId, erasing: true };
          return;
        }
        const curOv = overlayStateRef.current;
        const id = `stroke_${Date.now()}_${++seqRef.current}`;
        const style = {
          color: curOv.paletteColor,
          strokeWidth,
          opacity: tool === 'highlighter' ? 0.36 : 0.94,
          variant: 'solid',
        };
        if (tool === 'callout') {
          const prim = {
            id,
            type: 'callout',
            layerDepth: curOv.activeLayer,
            style,
            anchor: { mode: 'screen', x: pt.x, y: pt.y, w: 140, h: 28 },
            text: calloutText.trim() || l('overlay.tool.callout', 'Callout', 'Выноска'),
          };
          void commitPrimitive(prim);
          return;
        }
        const prim = {
          id,
          type: tool,
          layerDepth: curOv.activeLayer,
          style,
          ...(['pen', 'highlighter', 'arrow'].includes(tool)
            ? { points: [pt] }
            : { anchor: { mode: 'screen', x: pt.x, y: pt.y, w: 0, h: 0 } }),
        };
        drawStrokeRef.current = { pointerId: e.pointerId, start: pt, prim };
        setDraftPrimitive(prim);
      };

      const onDrawMove = (e) => {
        const active = drawStrokeRef.current;
        if (!active || (active.pointerId !== undefined && e.pointerId !== active.pointerId)) return;
        const pt = toCanvasPoint(e);
        if (active.erasing) {
          const hit = [...localPrimitives].reverse().find(p => diveOverlayHitTest(p, pt.x, pt.y, 14, viewport));
          if (hit) void erasePrimitive(hit.id);
          return;
        }
        const prev = active.prim;
        let next;
        if (prev.type === 'pen' || prev.type === 'highlighter') {
          const pts = prev.points || [];
          const last = pts[pts.length - 1];
          if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 2) return;
          next = { ...prev, points: [...pts, pt] };
        } else if (prev.type === 'arrow') {
          next = { ...prev, points: [active.start, pt] };
        } else {
          next = {
            ...prev,
            anchor: {
              mode: 'screen',
              x: Math.min(active.start.x, pt.x),
              y: Math.min(active.start.y, pt.y),
              w: Math.abs(pt.x - active.start.x),
              h: Math.abs(pt.y - active.start.y),
            },
          };
        }
        active.prim = next;
        setDraftPrimitive(next);
      };

      const onDrawUp = (e) => {
        const active = drawStrokeRef.current;
        if (!active || (active.pointerId !== undefined && e.pointerId !== active.pointerId)) return;
        drawStrokeRef.current = null;
        try { e.currentTarget?.releasePointerCapture?.(e.pointerId); } catch {}
        if (active.erasing) return;
        const prim = active.prim;
        setDraftPrimitive(null);
        if (!prim) return;
        if ((prim.type === 'pen' || prim.type === 'highlighter') && prim.points?.length === 1) {
          prim.points.push({ x: prim.points[0].x + 1, y: prim.points[0].y + 1 });
        }
        void commitPrimitive(prim);
      };

      const handleUndo = async () => {
        if (!localPrimitives.length) return;
        const last = localPrimitives[localPrimitives.length - 1];
        setLocalPrimitives(prev => prev.slice(0, -1));
        setRedoStack(prev => [...prev, last]);
        const res = await sendDive({ action: 'overlay.draw', op: 'undo', layerDepth: last.layerDepth || activeLayer });
        if (Array.isArray(res?.overlay?.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(res.overlay.primitives, prev));
        }
      };

      const handleRedo = async () => {
        if (!redoStack.length) return;
        const nextPrim = redoStack[redoStack.length - 1];
        setRedoStack(prev => prev.slice(0, -1));
        setLocalPrimitives(prev => [...prev, nextPrim]);
        const res = await sendDive({
          action: 'overlay.draw',
          op: 'upsert',
          layerDepth: nextPrim.layerDepth || activeLayer,
          style: nextPrim.style,
          primitive: nextPrim,
        });
        if (Array.isArray(res?.overlay?.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(res.overlay.primitives, prev));
        }
      };

      const handleClear = async () => {
        if (!localPrimitives.length && !draftPrimitive) return;
        setLocalPrimitives([]);
        setRedoStack([]);
        setDraftPrimitive(null);
        const res = await sendDive({ action: 'overlay.draw', op: 'clear' });
        if (Array.isArray(res?.overlay?.primitives)) {
          setLocalPrimitives(prev => diveOverlayReconcilePrimitives(res.overlay.primitives, prev));
        }
      };

      const closeOverlay = () => {
        setDrawOpen(false);
        setDismissedPrimSig(primSig || '__closed__');
        store.setDiveOverlayOpen?.(false);
      };

      const toggleDraw = () => {
        const nextDraw = !drawOpen;
        setDrawOpen(nextDraw);
        if (nextDraw && overlayStateRef.current.clickThrough) {
          setClickThrough(false);
          void configureOverlay({ clickThrough: false });
        }
      };

      const handleStopAll = async () => {
        if (busy) return;
        setBusy('stop');
        try {
          if (hasActiveSession && session?.id) {
            await sendDive({ action: session.phase === 'idle' ? 'discard' : 'stop', id: session.id });
          }
          if (hasActiveAuto && (autonomous?.runId || autonomous?.id)) {
            await sendDive({ action: 'autonomous.stop', id: autonomous.runId || autonomous.id, reason: 'user_stop' });
          }
          if (!hasActiveSession && !hasActiveAuto) {
            closeOverlay();
          }
        } finally {
          setBusy('');
        }
      };

      const handleSessionAction = async (action) => {
        if (!session?.id || busy) return;
        setBusy(action);
        try {
          await sendDive({ action, id: session.id });
        } finally {
          setBusy('');
        }
      };

      const handleAutonomousStart = async () => {
        if (busy || !autoGoal.trim()) return;
        const needsConsent = autoMode === 'co_pilot' || autoMode === 'autonomous_drive';
        if (needsConsent && !autoConsent) return;
        setBusy('auto_start');
        try {
          await sendDive({
            action: 'autonomous.start',
            mode: autoMode,
            goal: autoGoal.trim(),
            consent: needsConsent ? autoConsent : true,
          });
        } finally {
          setBusy('');
        }
      };

      const handleAutonomousConfirm = async (decision) => {
        if (!autonomous || busy) return;
        setBusy(decision);
        try {
          await sendDive({
            action: 'autonomous.confirm',
            id: autonomous.runId || autonomous.id,
            stepId: autonomous.stepId ?? autonomous.currentStep ?? 0,
            approvalId: autonomous.awaitingApprovalId,
            decision,
          });
        } finally {
          setBusy('');
        }
      };

      const handleContentInteract = async () => {
        if (busy || !contentPrompt.trim()) return;
        setBusy('content');
        try {
          const lastBox = [...localPrimitives].reverse().find(p => p.anchor && (p.anchor.w || p.anchor.h));
          const resolvedBox = lastBox ? diveOverlayResolveAnchor(lastBox.anchor, lastBox, viewport) : null;
          const region = resolvedBox && (resolvedBox.w || resolvedBox.h)
            ? {
                x: Math.max(0, Math.round(resolvedBox.x || 0)),
                y: Math.max(0, Math.round(resolvedBox.y || 0)),
                w: Math.max(40, Math.round(Math.abs(resolvedBox.w || 240))),
                h: Math.max(40, Math.round(Math.abs(resolvedBox.h || 160))),
              }
            : { x: 0, y: 0, w: viewport.width, h: viewport.height };
          const res = await sendDive({
            action: 'content.interact',
            id: session?.id,
            region,
            viewport: { width: viewport.width, height: viewport.height },
            prompt: contentPrompt.trim(),
            mode: contentCloud ? 'cloud' : 'local',
            cloudConsent: contentCloud,
          });
          if (res?.reply) setContentResult(res);
        } finally {
          setBusy('');
        }
      };

      if (!visible) return null;

      const { theme } = typeof applyDotsAppearanceStyle === 'function'
        ? applyDotsAppearanceStyle({ ...snap.settings, ...(snap.previewAppearance ?? {}) })
        : { theme: 'abyssal_whale' };
      const timerStr = typeof formatDurationSec === 'function'
        ? formatDurationSec(elapsedSec)
        : `${String(Math.floor(elapsedSec / 60)).padStart(2, '0')}:${String(elapsedSec % 60).padStart(2, '0')}`;
      const isCompactMode = capsuleMode === 'compact';
      const isSmallScreen = viewport.width < 520;
      const statusLabel = hasActiveAuto
        ? l(`autonomous.status.${autonomous.status}`, autonomous.status || 'Running', autonomous.status || 'Выполняется')
        : hasActiveSession
          ? l(`dive.phase${session.phase[0].toUpperCase()}${session.phase.slice(1)}`, session.phase, session.phase)
          : l('dive.title', 'DeepDive', 'DeepDive');

      return h(Fragment, null,
        h(DotsDiveDrawSurface, {
          primitives: localPrimitives,
          draftPrimitive,
          activeLayer,
          clickThrough,
          drawActive: drawOpen,
          viewport,
          onPointerDown: onDrawDown,
          onPointerMove: onDrawMove,
          onPointerUp: onDrawUp,
          t,
        }),
        h('aside', {
          ref: capsuleRef,
          className: `dots-overlay dots-dive-capsule${isCompactMode ? ' is-compact' : ''}${isSmallScreen ? ' is-narrow' : ''}`,
          'data-dots-theme': theme,
          'data-capsule-mode': capsuleMode,
          'data-quadrant': clampedPos.quadrant,
          'data-click-through': String(clickThrough),
          role: 'region',
          'aria-label': l('overlay.capsuleLabel', 'DeepDive command capsule', 'Командная капсула DeepDive'),
          style: {
            position: 'fixed',
            left: `${clampedPos.x}px`,
            top: `${clampedPos.y}px`,
            zIndex: 1245,
          },
        },
          isCompactMode
            ? h('div', { className: 'dots-dive-capsule-pill' },
                h('button', {
                  type: 'button',
                  className: 'dots-dive-drag-handle',
                  'aria-label': l('overlay.dragHandle', 'Drag overlay capsule', 'Перетащить капсулу'),
                  title: l(`overlay.quadrant.${clampedPos.quadrant}`, clampedPos.quadrant, clampedPos.quadrant),
                  onPointerDown: onDragStart,
                  onPointerMove: onDragMove,
                  onPointerUp: onDragEnd,
                  onPointerCancel: onDragEnd,
                }, '⋮⋮'),
                h(StatusDot, { status: session?.phase === 'paused' ? 'paused' : 'active', pulse: hasActiveSession || hasActiveAuto }),
                h('span', { className: 'dots-dive-capsule-title' }, statusLabel),
                (hasActiveSession || hasActiveAuto) && h('span', { className: 'dots-hint', style: { fontVariantNumeric: 'tabular-nums' } }, timerStr),
                h('button', {
                  type: 'button',
                  className: `dots-btn dots-btn-sm${drawOpen ? ' dots-btn-primary' : ''}`,
                  'aria-pressed': drawOpen,
                  onClick: toggleDraw,
                }, l('overlay.draw', 'Draw', 'Рисовать')),
                h('button', {
                  type: 'button',
                  className: 'dots-btn dots-btn-sm',
                  title: l('overlay.normal', 'Normal mode', 'Обычный режим'),
                  'aria-label': l('overlay.normal', 'Normal mode', 'Обычный режим'),
                  onClick: () => {
                    setCapsuleMode('normal');
                    void configureOverlay({ capsuleMode: 'normal' });
                  },
                }, h(SmallIcon, { kind: 'maximize', size: 13 })),
                h('button', {
                  type: 'button',
                  className: 'dots-btn dots-btn-sm' + ((hasActiveSession || hasActiveAuto) ? ' dots-btn-danger' : ''),
                  title: (hasActiveSession || hasActiveAuto) ? l('dive.stop', 'Stop', 'Стоп') : l('overlay.close', 'Hide overlay', 'Скрыть панель'),
                  'aria-label': (hasActiveSession || hasActiveAuto) ? l('dive.stop', 'Stop', 'Стоп') : l('overlay.close', 'Hide overlay', 'Скрыть панель'),
                  onClick: () => void handleStopAll(),
                }, h(SmallIcon, { kind: (hasActiveSession || hasActiveAuto) ? 'stop' : 'close', size: 13 })))
            : h('div', { className: 'dots-dive-capsule-body' },
                h('div', { className: 'dots-dive-capsule-head' },
                  h('button', {
                    type: 'button',
                    className: 'dots-dive-drag-handle',
                    'aria-label': l('overlay.dragHandle', 'Drag overlay capsule', 'Перетащить капсулу'),
                    title: l(`overlay.quadrant.${clampedPos.quadrant}`, clampedPos.quadrant, clampedPos.quadrant),
                    onPointerDown: onDragStart,
                    onPointerMove: onDragMove,
                    onPointerUp: onDragEnd,
                    onPointerCancel: onDragEnd,
                  }, '⋮⋮'),
                  h(StatusDot, { status: session?.phase === 'paused' ? 'paused' : 'active', pulse: hasActiveSession || hasActiveAuto }),
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { className: 'dots-dive-capsule-title' }, statusLabel),
                    h('div', { className: 'dots-hint', style: { fontSize: 11 } },
                      [
                        activeBot?.name,
                        hasActiveSession && session.count > 0 ? `${l('dive.phaseRecording', 'Steps', 'Шагов')} ${session.count}` : '',
                        hasActiveAuto ? `${autonomous.currentStep ?? 0}/${autonomous.totalSteps ?? 0}` : '',
                        (hasActiveSession || hasActiveAuto) ? timerStr : '',
                      ].filter(Boolean).join(' · '))),
                  h('button', {
                    type: 'button',
                    className: 'dots-bare-icon',
                    title: l('overlay.compact', 'Compact mode', 'Компактный режим'),
                    'aria-label': l('overlay.compact', 'Compact mode', 'Компактный режим'),
                    onClick: () => {
                      setCapsuleMode('compact');
                      void configureOverlay({ capsuleMode: 'compact' });
                    },
                  }, h(SmallIcon, { kind: 'minimize', size: 14 })),
                  h('button', {
                    type: 'button',
                    className: 'dots-bare-icon',
                    title: l('overlay.close', 'Hide overlay', 'Скрыть панель'),
                    'aria-label': l('overlay.close', 'Hide overlay', 'Скрыть панель'),
                    onClick: () => {
                      if (hasActiveSession || hasActiveAuto) {
                        setCapsuleMode('compact');
                        void configureOverlay({ capsuleMode: 'compact' });
                      } else {
                        closeOverlay();
                      }
                    },
                  }, h(SmallIcon, { kind: 'close', size: 14 }))),

                error && h('div', { role: 'alert', className: 'dots-banner dots-banner-error', style: { fontSize: 11.5 } }, error),

                h('div', { className: 'dots-dive-capsule-bar' },
                  h('button', {
                    type: 'button',
                    className: `dots-btn dots-btn-sm${expandedActions ? ' dots-btn-primary' : ''}`,
                    'aria-expanded': expandedActions,
                    onClick: () => {
                      const next = !expandedActions;
                      setExpandedActions(next);
                      void configureOverlay({ expandedActions: next });
                    },
                  }, expandedActions
                    ? l('overlay.collapseActions', 'Collapse actions', 'Скрыть действия')
                    : l('overlay.expandActions', 'Expand actions', 'Показать действия')),
                  h('button', {
                    type: 'button',
                    className: `dots-btn dots-btn-sm${drawOpen ? ' dots-btn-primary' : ''}`,
                    'aria-pressed': drawOpen,
                    onClick: toggleDraw,
                  }, h(SmallIcon, { kind: 'palette', size: 13 }),
                    drawOpen ? l('overlay.stopDrawing', 'Hide drawing tools', 'Скрыть рисование') : l('overlay.draw', 'Draw', 'Рисовать')),
                  h('button', {
                    type: 'button',
                    className: `dots-btn dots-btn-sm${clickThrough ? ' dots-btn-primary' : ''}`,
                    'aria-pressed': clickThrough,
                    onClick: () => {
                      const next = !clickThrough;
                      setClickThrough(next);
                      void configureOverlay({ clickThrough: next });
                    },
                  }, clickThrough
                    ? l('overlay.interactMode', 'Interact mode (click-through)', 'Режим взаимодействия (сквозные клики)')
                    : l('overlay.drawMode', 'Draw mode', 'Режим рисования')),
                  (hasActiveSession || hasActiveAuto) && h('button', {
                    type: 'button',
                    className: 'dots-btn dots-btn-sm dots-btn-danger',
                    disabled: Boolean(busy),
                    onClick: () => void handleStopAll(),
                  }, l('dive.stop', 'Stop', 'Стоп'))),

                hasActiveAuto && autonomous.awaitingApprovalId && h('div', { className: 'dots-banner', role: 'alert', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
                  h('strong', { style: { fontSize: 12 } }, l('autonomous.awaitingApproval', 'Awaiting your confirmation before acting', 'Требуется ваше подтверждение перед действием')),
                  autonomous.targetApp && h('span', { className: 'dots-hint' }, autonomous.targetApp),
                  h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm dots-btn-primary',
                      disabled: Boolean(busy),
                      onClick: () => void handleAutonomousConfirm('approve'),
                    }, l('autonomous.approve', 'Approve step', 'Подтвердить шаг')),
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm dots-btn-danger',
                      disabled: Boolean(busy),
                      onClick: () => void handleAutonomousConfirm('reject'),
                    }, l('autonomous.reject', 'Reject step', 'Отклонить шаг')))),

                drawOpen && h('div', { className: 'dots-dive-draw-toolbar', role: 'region', 'aria-label': l('overlay.draw', 'Draw', 'Рисовать') },
                  h('div', { className: 'dots-dive-tool-grid' },
                    ...DIVE_OVERLAY_TOOLS.map(item => h('button', {
                      key: item,
                      type: 'button',
                      className: `dots-btn dots-btn-sm${tool === item ? ' dots-btn-primary' : ''}`,
                      'aria-pressed': tool === item,
                      onClick: () => {
                        setTool(item);
                        if (clickThrough) {
                          setClickThrough(false);
                          void configureOverlay({ clickThrough: false });
                        }
                      },
                    }, l(`overlay.tool.${item}`, item, item)))),
                  tool === 'callout' && h('input', {
                    type: 'text',
                    className: 'dots-input',
                    maxLength: 80,
                    value: calloutText,
                    'aria-label': l('overlay.calloutPrompt', 'Callout label', 'Текст выноски'),
                    placeholder: l('overlay.calloutPlaceholder', 'Note for this highlight…', 'Пояснение к пометке…'),
                    onChange: e => setCalloutText(e.target.value),
                  }),
                  h('div', { className: 'dots-dive-palette-row', role: 'group', 'aria-label': l('overlay.colorPalette', 'Brush color', 'Цвет кисти') },
                    ...DIVE_OVERLAY_COLORS.map(hex => h('button', {
                      key: hex,
                      type: 'button',
                      className: `dots-dive-color-swatch${paletteColor === hex ? ' is-selected' : ''}`,
                      'aria-label': hex,
                      'aria-pressed': paletteColor === hex,
                      style: { background: hex },
                      onClick: () => {
                        setPaletteColor(hex);
                        void configureOverlay({ paletteColor: hex });
                      },
                    }))),
                  h('div', { className: 'dots-dive-layer-row' },
                    h('label', { className: 'dots-label', style: { flex: 1, minWidth: 120 } },
                      l('overlay.layerLabel', 'Layer depth', 'Глубина слоя'),
                      h('select', {
                        className: 'dots-select',
                        'aria-label': l('overlay.layerLabel', 'Layer depth', 'Глубина слоя'),
                        value: activeLayer,
                        onChange: e => {
                          const nextLayer = e.target.value;
                          setActiveLayer(nextLayer);
                          void configureOverlay({ activeLayer: nextLayer });
                        },
                      }, ...DIVE_OVERLAY_LAYERS.map(layer => h('option', { key: layer, value: layer },
                        l(`overlay.layer.${layer}`, layer, layer))))),
                    h('label', { className: 'dots-label', style: { width: 84 } },
                      l('overlay.strokeWidth', 'Stroke size', 'Толщина'),
                      h('select', {
                        className: 'dots-select',
                        'aria-label': l('overlay.strokeWidth', 'Stroke size', 'Толщина'),
                        value: String(strokeWidth),
                        onChange: e => setStrokeWidth(Number(e.target.value) || 3),
                      },
                        h('option', { value: '2' }, '2px'),
                        h('option', { value: '3' }, '3px'),
                        h('option', { value: '6' }, '6px'),
                        h('option', { value: '10' }, '10px')))),
                  h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm',
                      disabled: !localPrimitives.length,
                      onClick: () => void handleUndo(),
                    }, l('overlay.undo', 'Undo', 'Отменить')),
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm',
                      disabled: !redoStack.length,
                      onClick: () => void handleRedo(),
                    }, l('overlay.redo', 'Redo', 'Повторить')),
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm',
                      disabled: !localPrimitives.length && !draftPrimitive,
                      onClick: () => void handleClear(),
                    }, l('overlay.clear', 'Clear', 'Очистить')))),

                expandedActions && h('div', { className: 'dots-dive-expanded-drawer' },
                  hasActiveSession && ['recording', 'paused'].includes(session.phase) && h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    session.phase === 'recording' && h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm dots-btn-primary',
                      disabled: Boolean(busy),
                      onClick: () => void handleSessionAction('mark'),
                    }, l('dive.markStep', 'Mark step', 'Отметить шаг')),
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm',
                      disabled: Boolean(busy),
                      onClick: () => void handleSessionAction(session.phase === 'paused' ? 'resume' : 'pause'),
                    }, session.phase === 'paused' ? l('dive.resume', 'Resume', 'Продолжить') : l('dive.pause', 'Pause', 'Пауза'))),

                  h('div', { className: 'dots-dive-auto-panel' },
                    h('label', { className: 'dots-label' },
                      l('autonomous.modeLabel', 'Execution mode', 'Режим работы'),
                      h('select', {
                        className: 'dots-select',
                        'aria-label': l('autonomous.modeLabel', 'Execution mode', 'Режим работы'),
                        value: autoMode,
                        disabled: hasActiveAuto,
                        onChange: e => { setAutoMode(e.target.value); setAutoConsent(false); },
                      }, ...DIVE_AUTONOMOUS_MODES.map(m => h('option', { key: m, value: m },
                        l(`autonomous.mode.${m}`, m, m))))),
                    !hasActiveAuto ? h(Fragment, null,
                      h('input', {
                        type: 'text',
                        className: 'dots-input',
                        maxLength: 240,
                        value: autoGoal,
                        'aria-label': l('autonomous.goalPlaceholder', 'Describe the task goal…', 'Опишите цель задачи…'),
                        placeholder: l('autonomous.goalPlaceholder', 'Describe the task goal…', 'Опишите цель задачи…'),
                        onChange: e => setAutoGoal(e.target.value),
                      }),
                      (autoMode === 'co_pilot' || autoMode === 'autonomous_drive') && h('label', {
                        className: 'dots-label',
                        style: { display: 'flex', alignItems: 'start', gap: 6, fontSize: 11.5 },
                      },
                        h('input', {
                          type: 'checkbox',
                          checked: autoConsent,
                          onChange: e => setAutoConsent(e.target.checked),
                        }),
                        l('autonomous.consentLabel', 'Allow supervised screen actions for this session', 'Разрешить управляемые действия на экране в этом сеансе')),
                      h('button', {
                        type: 'button',
                        className: 'dots-btn dots-btn-sm dots-btn-primary',
                        disabled: Boolean(busy) || !autoGoal.trim() || ((autoMode === 'co_pilot' || autoMode === 'autonomous_drive') && !autoConsent),
                        onClick: () => void handleAutonomousStart(),
                      }, l('autonomous.start', 'Start task', 'Запустить')))
                    : h('button', {
                        type: 'button',
                        className: 'dots-btn dots-btn-sm dots-btn-danger',
                        disabled: Boolean(busy),
                        onClick: () => void sendDive({ action: 'autonomous.stop', id: autonomous.runId || autonomous.id, reason: 'user_stop' }),
                      }, l('autonomous.stop', 'Stop task', 'Остановить'))),

                  h('div', { className: 'dots-dive-content-panel' },
                    h('button', {
                      type: 'button',
                      className: 'dots-btn dots-btn-sm',
                      'aria-expanded': contentOpen,
                      onClick: () => setContentOpen(v => !v),
                    }, l('overlay.contentInteract', 'Ask about screen', 'Спросить по экрану')),
                    contentOpen && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                      h('input', {
                        type: 'text',
                        className: 'dots-input',
                        maxLength: 300,
                        value: contentPrompt,
                        'aria-label': l('overlay.contentPromptPlaceholder', 'Ask about the selected region or visible content…', 'Спросите про выбранную область или экран…'),
                        placeholder: l('overlay.contentPromptPlaceholder', 'Ask about the selected region or visible content…', 'Спросите про выбранную область или экран…'),
                        onChange: e => setContentPrompt(e.target.value),
                      }),
                      h('label', { className: 'dots-label', style: { display: 'flex', alignItems: 'start', gap: 6, fontSize: 11.5 } },
                        h('input', {
                          type: 'checkbox',
                          checked: contentCloud,
                          onChange: e => setContentCloud(e.target.checked),
                        }),
                        l('overlay.cloudConsentLabel', 'Allow cloud processing for this region', 'Разрешить облачную обработку для этой области')),
                      h('button', {
                        type: 'button',
                        className: 'dots-btn dots-btn-sm dots-btn-primary',
                        disabled: Boolean(busy) || !contentPrompt.trim(),
                        onClick: () => void handleContentInteract(),
                      }, l('overlay.contentSend', 'Analyze region', 'Разобрать область')),
                      contentResult && h('div', { className: 'dots-banner', role: 'status', style: { flexDirection: 'column', alignItems: 'start', gap: 4 } },
                        contentResult.localOnly && h(Badge, { tone: 'accent' }, l('overlay.localOnlyBadge', 'Local only', 'Только локально')),
                        h('div', { style: { fontSize: 12, overflowWrap: 'anywhere' } }, contentResult.reply))))))));
    }
