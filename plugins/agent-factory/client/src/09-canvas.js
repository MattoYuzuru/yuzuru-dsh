    // -------------------------------------------------------------------------
    // Progressive Animated SVG Process Graph (`FactoryGraphCanvas`)
    // -------------------------------------------------------------------------

    let canvasInstanceSeq = 0;

    function LiveNodePhaseCaption({ x, y, phaseKey, roundPart, startedAt, maxChars, fill, lang, t, now }) {
      const phaseDur = startedAt ? fmtDuration(Math.max(0, now - startedAt), lang) : '';
      const text = `● ${t(phaseKey)}${roundPart}${phaseDur ? ` · ${phaseDur}` : ''}`;
      return h('text', { x, y, fontSize: 10, fontWeight: 500, fill }, truncate(text, maxChars));
    }

    function formatCameraTransform(cam, centerX, centerY) {
      const z = cam?.zoom ?? 1;
      const px = cam?.x ?? 0;
      const py = cam?.y ?? 0;
      if (Math.abs(z - 1) < 0.0005 && Math.abs(px) < 0.05 && Math.abs(py) < 0.05) return '';
      return `translate(${(centerX + px).toFixed(2)}, ${(centerY + py).toFixed(2)}) scale(${z.toFixed(4)}) translate(${(-centerX).toFixed(2)}, ${(-centerY).toFixed(2)})`;
    }

    function FactoryGraphCanvas({
      run,
      nowTick = Date.now(),
      orientation = 'TB',
      selected,
      onSelect,
      liveProgress,
      onStop,
      stopping,
      t,
    }) {
      const lang = t('_lang') === 'ru' ? 'ru' : 'en';
      const svgUidRef = useRef(null);
      if (!svgUidRef.current) svgUidRef.current = `afg-${++canvasInstanceSeq}`;
      const svgUid = svgUidRef.current;
      const graph = run?.graph;
      const nodes = graph?.nodes ?? [];
      const rawEdges = graph?.edges ?? [];

      const [hoveredNodeId, setHoveredNodeId] = useState(null);
      const [showEscalations, setShowEscalations] = useState(false);
      const [showObserver, setShowObserver] = useState(false);
      const [isPanning, setIsPanning] = useState(false);
      const [isMinimapDragging, setIsMinimapDragging] = useState(false);
      const camRef = useRef({ x: 0, y: 0, zoom: 1 });
      const dragRef = useRef(null);
      const mmDragRef = useRef(null);
      const mmSuppressClickRef = useRef(false);
      const camRafRef = useRef(null);
      const camTweenRafRef = useRef(null);
      const canvasWrapRef = useRef(null);
      const viewportGroupRef = useRef(null);
      const mmLensRef = useRef(null);
      const zoomBadgeRef = useRef(null);

      const observerLog = useMemo(() => {
        if (Array.isArray(run?.observerCheckpoints) && run.observerCheckpoints.length > 0) return run.observerCheckpoints;
        if (Array.isArray(run?.observerLog) && run.observerLog.length > 0) return run.observerLog;
        return [];
      }, [run?.observerCheckpoints, run?.observerLog]);

      // Count blocker / intervention edges for the calm toggle pill
      const escalationEdges = useMemo(
        () => rawEdges.filter(e => e.kind === 'blocker' || e.kind === 'intervention'),
        [rawEdges],
      );

      // ALWAYS compute layout & routed paths across ALL non-ralph edges so hover/select NEVER shifts viewBox or node positions!
      const allNonRalphEdges = useMemo(
        () => rawEdges.filter(e => e && e.kind !== 'ralph-loop' && e.from !== e.to),
        [rawEdges],
      );

      const baseLayout = useMemo(() => computeGraphLayout(graph, orientation), [graph, orientation]);
      const routed = useMemo(
        () => computeEdgePaths(baseLayout, allNonRalphEdges, orientation),
        [baseLayout, allNonRalphEdges, orientation],
      );
      const revealTimeline = useMemo(() => computeRevealTimeline(graph), [graph]);
      const tierHeaderData = useMemo(
        () => computeTierHeaders(graph, baseLayout, routed, orientation, t),
        [graph, baseLayout, routed, orientation, t],
      );
      const tierHeaderBand = tierHeaderData.bandHeight ?? 0;
      const tierHeaderLeft = tierHeaderData.bandWidth ?? 0;
      const tierHeaders = tierHeaderData.headers;
      const vbLeft = -tierHeaderLeft;
      const vbTop = -tierHeaderBand;
      const vbWidth = routed.bounds.width + tierHeaderLeft;
      const vbHeight = routed.bounds.height + tierHeaderBand;
      const centerX = vbLeft + vbWidth / 2;
      const centerY = vbTop + vbHeight / 2;
      const baseVb = useMemo(
        () => ({ x: vbLeft, y: vbTop, w: vbWidth, h: vbHeight }),
        [vbLeft, vbTop, vbWidth, vbHeight],
      );

      // Visibility filter applied ONLY at render time (rock-steady geometry on hover/select)
      const visibleEdgeIds = useMemo(() => {
        const ids = new Set();
        const focusId = hoveredNodeId || (selected?.kind === 'node' ? selected.id : null);
        for (const e of allNonRalphEdges) {
          if (e.kind === 'blocker' || e.kind === 'intervention') {
            if (
              e.active
              || showEscalations
              || (focusId && (e.from === focusId || e.to === focusId))
              || (selected?.kind === 'edge' && selected.id === e.id)
            ) {
              ids.add(e.id);
            }
          } else {
            ids.add(e.id);
          }
        }
        return ids;
      }, [allNonRalphEdges, showEscalations, hoveredNodeId, selected]);

      // Progressive reveal (triggers ONLY on initial graph arrival or true topology change — NEVER on edit_plan version bumps!)
      const [revealElapsed, setRevealElapsed] = useState(Infinity);
      const [cameraVb, setCameraVb] = useState(null);
      const prevRunMetaRef = useRef({ id: null, hadGraph: false, topologyKey: null });
      const revealedKeyRef = useRef(null);
      const animRafRef = useRef(null);
      const revealCamRef = useRef(null);
      const layoutDataRef = useRef({ routed, revealTimeline, tierHeaderBand, tierHeaderLeft, baseVb, centerX, centerY, orientation });
      layoutDataRef.current = { routed, revealTimeline, tierHeaderBand, tierHeaderLeft, baseVb, centerX, centerY, orientation };

      const getZoomBounds = useCallback(() => {
        const wrapRect = canvasWrapRef.current?.getBoundingClientRect?.() ?? null;
        return computeReadableZoomBounds(layoutDataRef.current.baseVb, wrapRect, layoutDataRef.current.orientation);
      }, []);

      const prefersReducedMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const nodeSignature = nodes.map(n => n.id).join(',');
      // Intentionally excludes `graph.version`: saving node edits / model swaps must NEVER reset camera or replay reveal!
      const topologyKey = nodes.length > 0 ? `${run?.id ?? ''}:${nodeSignature}` : null;

      const cancelCameraTween = useCallback(() => {
        if (camTweenRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(camTweenRafRef.current);
          camTweenRafRef.current = null;
        }
      }, []);

      // Direct 120fps DOM update for viewport transform, dot-grid parallax, minimap lens, and zoom badge (0 React re-renders!)
      const applyCameraToDom = useCallback(() => {
        const cam = camRef.current;
        const { baseVb: vb, centerX: cx, centerY: cy } = layoutDataRef.current;
        const wrap = canvasWrapRef.current;
        const wrapRect = wrap?.getBoundingClientRect?.() ?? null;

        if (viewportGroupRef.current) {
          const tf = formatCameraTransform(cam, cx, cy);
          if (tf) viewportGroupRef.current.setAttribute('transform', tf);
          else viewportGroupRef.current.removeAttribute('transform');
        }

        if (wrap?.style && wrapRect && wrapRect.width > 0 && wrapRect.height > 0 && vb.w > 0 && vb.h > 0) {
          const svgScale = Math.min(wrapRect.width / vb.w, wrapRect.height / vb.h);
          const gridStep = Math.max(10, Math.min(48, 22 * cam.zoom));
          wrap.style.backgroundSize = `${gridStep.toFixed(1)}px ${gridStep.toFixed(1)}px`;
          wrap.style.backgroundPosition = `${(cam.x * svgScale).toFixed(1)}px ${(cam.y * svgScale).toFixed(1)}px`;
        }

        if (mmLensRef.current && vb.w > 0 && vb.h > 0) {
          const lens = computeMinimapViewportRect(cam, vb, wrapRect);
          mmLensRef.current.setAttribute('x', lens.x.toFixed(1));
          mmLensRef.current.setAttribute('y', lens.y.toFixed(1));
          mmLensRef.current.setAttribute('width', lens.w.toFixed(1));
          mmLensRef.current.setAttribute('height', lens.h.toFixed(1));
        }

        if (zoomBadgeRef.current) {
          zoomBadgeRef.current.textContent = `${Math.round((cam.zoom ?? 1) * 100)}%`;
        }
      }, []);

      const scheduleCameraDomSync = useCallback(() => {
        if (typeof requestAnimationFrame !== 'function') {
          applyCameraToDom();
          return;
        }
        if (camRafRef.current) return;
        camRafRef.current = requestAnimationFrame(() => {
          camRafRef.current = null;
          applyCameraToDom();
        });
      }, [applyCameraToDom]);

      const setCameraImmediate = useCallback((nextCam) => {
        cancelCameraTween();
        const { maxZoom } = getZoomBounds();
        camRef.current = {
          x: Number.isFinite(nextCam.x) ? nextCam.x : 0,
          y: Number.isFinite(nextCam.y) ? nextCam.y : 0,
          zoom: Math.max(0.2, Math.min(maxZoom, Number.isFinite(nextCam.zoom) ? nextCam.zoom : 1)),
        };
        scheduleCameraDomSync();
      }, [cancelCameraTween, getZoomBounds, scheduleCameraDomSync]);

      const animateCameraTo = useCallback((targetX, targetY, targetZoom, durationMs = 220) => {
        cancelCameraTween();
        const { maxZoom } = getZoomBounds();
        const clampedZ = Math.max(0.2, Math.min(maxZoom, targetZoom));
        if (prefersReducedMotion || typeof requestAnimationFrame !== 'function' || durationMs <= 0) {
          setCameraImmediate({ x: targetX, y: targetY, zoom: clampedZ });
          return;
        }
        const from = { ...camRef.current };
        const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const step = () => {
          const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const tNorm = Math.min(1, (nowTs - startAt) / durationMs);
          const ease = 1 - Math.pow(1 - tNorm, 3);
          camRef.current = {
            x: from.x + (targetX - from.x) * ease,
            y: from.y + (targetY - from.y) * ease,
            zoom: from.zoom + (clampedZ - from.zoom) * ease,
          };
          applyCameraToDom();
          if (tNorm < 1) {
            camTweenRafRef.current = requestAnimationFrame(step);
          } else {
            camTweenRafRef.current = null;
          }
        };
        camTweenRafRef.current = requestAnimationFrame(step);
      }, [cancelCameraTween, prefersReducedMotion, setCameraImmediate, applyCameraToDom]);

      // Clean up rAF handles on unmount
      useEffect(() => () => {
        if (camRafRef.current && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(camRafRef.current);
        if (camTweenRafRef.current && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(camTweenRafRef.current);
      }, []);

      // Re-sync minimap lens & grid cleanly when container resizes or layout updates
      useEffect(() => {
        applyCameraToDom();
        const el = canvasWrapRef.current;
        if (!el || typeof ResizeObserver !== 'function') return undefined;
        const ro = new ResizeObserver(() => applyCameraToDom());
        ro.observe(el);
        return () => ro.disconnect();
      }, [applyCameraToDom, baseVb]);

      // Reset camera cleanly when switching runs OR toggling TB <-> LR orientation
      useEffect(() => {
        setCameraImmediate({ x: 0, y: 0, zoom: 1 });
        setHoveredNodeId(null);
        setShowEscalations(false);
        setShowObserver(false);
      }, [run?.id, orientation, setCameraImmediate]);

      // Trigger progressive reveal ONLY on initial planning->planned arrival (never on edit_plan or live mutations!)
      useEffect(() => {
        const prev = prevRunMetaRef.current;
        const hasGraph = Boolean(topologyKey);
        const sameRun = prev.id === run?.id;
        const transitionedFromNoGraph = sameRun && !prev.hadGraph && hasGraph;

        prevRunMetaRef.current = { id: run?.id ?? null, hadGraph: hasGraph, topologyKey };

        if (!hasGraph) {
          if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(animRafRef.current);
            animRafRef.current = null;
          }
          setRevealElapsed(Infinity);
          setCameraVb(null);
          revealCamRef.current = null;
          return;
        }

        // Opening an existing run or incremental topology update -> preserve user camera immediately!
        if (!sameRun || !transitionedFromNoGraph) {
          revealedKeyRef.current = topologyKey;
          if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(animRafRef.current);
            animRafRef.current = null;
          }
          setRevealElapsed(Infinity);
          setCameraVb(null);
          revealCamRef.current = null;
          return;
        }

        if (revealedKeyRef.current === topologyKey) return;

        const shouldAnimate = transitionedFromNoGraph
          && !prefersReducedMotion
          && typeof requestAnimationFrame === 'function';

        revealedKeyRef.current = topologyKey;

        if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(animRafRef.current);
          animRafRef.current = null;
        }

        if (!shouldAnimate) {
          setRevealElapsed(Infinity);
          setCameraVb(null);
          revealCamRef.current = null;
          return;
        }

        const { routed: curRouted, revealTimeline: curTimeline, tierHeaderBand: curBand } = layoutDataRef.current;
        const fullVb = { x: 0, y: -curBand, w: curRouted.bounds.width, h: curRouted.bounds.height + curBand };
        const firstId = curTimeline.orderedNodeIds[0];
        const firstPos = firstId ? curRouted.positions.get(firstId) : null;
        const initW = Math.min(fullVb.w, Math.max(460, (firstPos?.w ?? 264) + 200));
        const initH = Math.min(fullVb.h, Math.max(280, (firstPos?.h ?? 104) + 180));
        const initVb = firstPos
          ? {
              x: Math.max(fullVb.x, Math.min(fullVb.x + fullVb.w - initW, firstPos.cx - initW / 2)),
              y: Math.max(fullVb.y, Math.min(fullVb.y + fullVb.h - initH, firstPos.cy - initH / 2)),
              w: initW,
              h: initH,
            }
          : fullVb;

        revealCamRef.current = { ...initVb };
        setCameraVb({ ...initVb });
        setRevealElapsed(0);

        const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const endDelay = curTimeline.totalDurationMs + 560;

        const tick = () => {
          const { routed: liveRouted, revealTimeline: liveTimeline, tierHeaderBand: liveBand } = layoutDataRef.current;
          const liveFullVb = { x: 0, y: -liveBand, w: liveRouted.bounds.width, h: liveRouted.bounds.height + liveBand };
          const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const elapsed = nowTs - startAt;
          setRevealElapsed(elapsed);

          let rMinX = Infinity;
          let rMinY = Infinity;
          let rMaxX = -Infinity;
          let rMaxY = -Infinity;
          for (const [nid, revealAt] of liveTimeline.nodeRevealMs.entries()) {
            if (revealAt <= elapsed) {
              const p = liveRouted.positions.get(nid);
              if (!p) continue;
              if (p.x < rMinX) rMinX = p.x;
              if (p.y < rMinY) rMinY = p.y;
              if (p.x + p.w > rMaxX) rMaxX = p.x + p.w;
              if (p.y + p.h > rMaxY) rMaxY = p.y + p.h;
            }
          }

          let target = liveFullVb;
          if (elapsed < liveTimeline.totalDurationMs + 220 && Number.isFinite(rMinX)) {
            const padX = 96;
            const padY = 72;
            const boxW = Math.min(liveFullVb.w, Math.max(460, (rMaxX - rMinX) + padX * 2));
            const boxH = Math.min(liveFullVb.h, Math.max(280, (rMaxY - rMinY) + padY * 2));
            const cx = (rMinX + rMaxX) / 2;
            const cy = (rMinY + rMaxY) / 2;
            target = {
              x: Math.max(liveFullVb.x, Math.min(liveFullVb.x + liveFullVb.w - boxW, cx - boxW / 2)),
              y: Math.max(liveFullVb.y, Math.min(liveFullVb.y + liveFullVb.h - boxH, cy - boxH / 2)),
              w: boxW,
              h: boxH,
            };
          }

          const cur = revealCamRef.current ?? target;
          const lerp = 0.16;
          const next = {
            x: cur.x + (target.x - cur.x) * lerp,
            y: cur.y + (target.y - cur.y) * lerp,
            w: cur.w + (target.w - cur.w) * lerp,
            h: cur.h + (target.h - cur.h) * lerp,
          };
          revealCamRef.current = next;
          setCameraVb(next);

          const settled = elapsed >= endDelay
            && Math.abs(next.x - liveFullVb.x) < 1
            && Math.abs(next.y - liveFullVb.y) < 1
            && Math.abs(next.w - liveFullVb.w) < 1
            && Math.abs(next.h - liveFullVb.h) < 1;

          if (settled) {
            setRevealElapsed(Infinity);
            setCameraVb(null);
            revealCamRef.current = null;
            animRafRef.current = null;
            return;
          }
          animRafRef.current = requestAnimationFrame(tick);
        };

        animRafRef.current = requestAnimationFrame(tick);
        return () => {
          if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(animRafRef.current);
            animRafRef.current = null;
          }
        };
      }, [run?.id, topologyKey, prefersReducedMotion]);

      const finishRevealNow = useCallback(() => {
        if (animRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(animRafRef.current);
          animRafRef.current = null;
        }
        setRevealElapsed(Infinity);
        setCameraVb(null);
      }, []);

      // Miro-style native non-passive wheel handler:
      //  - Two-finger trackpad scroll (no ctrl/meta) -> silky 1:1 2D panning
      //  - Trackpad pinch (`ctrlKey`) or Cmd/Ctrl+Wheel -> smooth continuous cursor-anchored zoom
      useEffect(() => {
        const el = canvasWrapRef.current;
        if (!el || typeof el.addEventListener !== 'function') return undefined;
        const handleWheel = (e) => {
          // Allow scrolling inside floating popovers (e.g. Flow Observer list)
          if (e.target?.closest?.('.af-observer-pop')) return;
          e.preventDefault();
          finishRevealNow();
          cancelCameraTween();
          const rect = el.getBoundingClientRect?.();
          const { baseVb: vb } = layoutDataRef.current;
          const mult = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 240 : 1);
          const dx = (e.deltaX || 0) * mult;
          const dy = (e.deltaY || 0) * mult;

          if (e.ctrlKey || e.metaKey) {
            // Trackpad pinch sends small fractional deltaY with ctrlKey=true; discrete Cmd+wheel sends larger ticks
            const clampedDy = Math.max(-120, Math.min(120, dy));
            const factor = Math.exp(-clampedDy * 0.0085);
            const { maxZoom } = computeReadableZoomBounds(vb, rect, layoutDataRef.current.orientation);
            const nextCam = applyCursorZoom(camRef.current, camRef.current.zoom * factor, e.clientX, e.clientY, rect, vb, maxZoom);
            camRef.current = nextCam;
            scheduleCameraDomSync();
          } else {
            const svgScale = (rect && rect.width > 0 && rect.height > 0 && vb.w > 0 && vb.h > 0)
              ? Math.min(rect.width / vb.w, rect.height / vb.h)
              : 1;
            const invScale = svgScale > 0 ? (1 / svgScale) : 1;
            camRef.current = {
              x: camRef.current.x - dx * invScale,
              y: camRef.current.y - dy * invScale,
              zoom: camRef.current.zoom,
            };
            scheduleCameraDomSync();
          }
        };
        el.addEventListener('wheel', handleWheel, { passive: false });
        return () => el.removeEventListener('wheel', handleWheel);
      }, [finishRevealNow, cancelCameraTween, scheduleCameraDomSync]);

      const resetView = useCallback(() => {
        finishRevealNow();
        animateCameraTo(0, 0, 1, 240);
      }, [finishRevealNow, animateCameraTo]);

      const zoomByStep = useCallback((factor) => {
        finishRevealNow();
        const cur = camRef.current;
        const { maxZoom } = getZoomBounds();
        const nextZ = Math.max(0.2, Math.min(maxZoom, cur.zoom * factor));
        const ratio = nextZ / Math.max(0.2, cur.zoom);
        animateCameraTo(cur.x * ratio, cur.y * ratio, nextZ, 180);
      }, [finishRevealNow, getZoomBounds, animateCameraTo]);

      const centerOnGraphPoint = useCallback((gx, gy, targetZoom = null, animate = false) => {
        finishRevealNow();
        const { centerX: cx, centerY: cy } = layoutDataRef.current;
        const { maxZoom } = getZoomBounds();
        const nextZoom = targetZoom !== null ? Math.max(0.2, Math.min(maxZoom, targetZoom)) : camRef.current.zoom;
        const nextX = (cx - gx) * nextZoom;
        const nextY = (cy - gy) * nextZoom;
        if (animate) {
          animateCameraTo(nextX, nextY, nextZoom, 240);
        } else {
          setCameraImmediate({ x: nextX, y: nextY, zoom: nextZoom });
        }
      }, [finishRevealNow, getZoomBounds, animateCameraTo, setCameraImmediate]);

      const focusActiveNode = useCallback(() => {
        const activeTarget = nodes.find(n => n.status === 'running')
          ?? nodes.find(n => n.status === 'waiting-user')
          ?? nodes.find(n => n.status === 'blocked' || n.status === 'failed')
          ?? (selected?.kind === 'node' ? nodes.find(n => n.id === selected.id) : null)
          ?? nodes[0];
        if (!activeTarget) return;
        const pos = routed.positions.get(activeTarget.id);
        if (!pos) return;
        const { readableZoom } = getZoomBounds();
        const curZ = camRef.current.zoom;
        const targetZ = Math.max(readableZoom, curZ > readableZoom ? curZ : readableZoom);
        centerOnGraphPoint(pos.cx, pos.cy, targetZ, true);
        onSelect?.({ kind: 'node', id: activeTarget.id });
      }, [nodes, selected, routed.positions, getZoomBounds, centerOnGraphPoint, onSelect]);

      const cycleNotableNode = useCallback((dir = 1) => {
        if (nodes.length === 0) return;
        const priority = nodes.filter(n => ['running', 'waiting-user', 'blocked', 'failed'].includes(n.status));
        const pool = priority.length > 0 ? priority : nodes;
        const curIdx = selected?.kind === 'node' ? pool.findIndex(n => n.id === selected.id) : -1;
        const nextIdx = curIdx < 0 ? (dir >= 0 ? 0 : pool.length - 1) : (curIdx + dir + pool.length) % pool.length;
        const target = pool[nextIdx];
        if (!target) return;
        const pos = routed.positions.get(target.id);
        if (pos) {
          const { readableZoom } = getZoomBounds();
          centerOnGraphPoint(pos.cx, pos.cy, Math.max(1.15, readableZoom), true);
        }
        onSelect?.({ kind: 'node', id: target.id });
      }, [nodes, selected, routed.positions, getZoomBounds, centerOnGraphPoint, onSelect]);

      const onCanvasKeyDown = (e) => {
        if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
        if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          focusActiveNode();
        } else if (e.key === '0') {
          e.preventDefault();
          resetView();
        } else if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          zoomByStep(1.22);
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          zoomByStep(1 / 1.22);
        } else if (e.key === ']') {
          e.preventDefault();
          cycleNotableNode(1);
        } else if (e.key === '[') {
          e.preventDefault();
          cycleNotableNode(-1);
        } else if (e.key === 'Escape') {
          if (showObserver) setShowObserver(false);
          else onSelect?.(null);
        }
      };

      const onPointerDown = (e) => {
        // Ignore right-click / context menu button so context menu never triggers canvas panning
        if (e.button !== 0 && e.button !== 1) return;
        const isMiddle = e.button === 1;
        if (!isMiddle && e.target.closest?.('[data-af-interactive="true"]')) return;
        if (isMiddle) e.preventDefault();
        finishRevealNow();
        cancelCameraTween();
        const rect = canvasWrapRef.current?.getBoundingClientRect?.();
        const vbW = vbWidth || 1;
        const vbH = vbHeight || 1;
        // SVG preserveAspectRatio="xMidYMid meet" maps 1 screen px -> max(vbW/rectW, vbH/rectH) viewBox units
        const scale = rect && rect.width > 0 && rect.height > 0
          ? Math.max(vbW / rect.width, vbH / rect.height)
          : 1;
        e.currentTarget?.setPointerCapture?.(e.pointerId);
        dragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startPanX: camRef.current.x,
          startPanY: camRef.current.y,
          scale,
        };
        setIsPanning(true);
      };
      const onPointerMove = (e) => {
        if (!dragRef.current) return;
        const { startX, startY, startPanX, startPanY, scale } = dragRef.current;
        camRef.current = {
          x: startPanX + (e.clientX - startX) * scale,
          y: startPanY + (e.clientY - startY) * scale,
          zoom: camRef.current.zoom,
        };
        scheduleCameraDomSync();
      };
      const onPointerUp = (e) => {
        if (!dragRef.current) return;
        try { e?.currentTarget?.releasePointerCapture?.(dragRef.current.pointerId); } catch {}
        dragRef.current = null;
        setIsPanning(false);
      };

      // Drag-to-Fly Minimap handlers (press & hold anywhere on minimap to glide across the graph at 120fps)
      const onMinimapPointerDown = (e) => {
        e.stopPropagation();
        e.preventDefault();
        finishRevealNow();
        cancelCameraTween();
        const mmEl = e.currentTarget;
        const rect = mmEl.getBoundingClientRect?.();
        const pt = mapMinimapClickToGraphPoint(e.clientX, e.clientY, rect, baseVb, 5);
        if (!pt) return;
        mmEl.setPointerCapture?.(e.pointerId);
        const wrapRect = canvasWrapRef.current?.getBoundingClientRect?.() ?? null;
        const lens = computeMinimapViewportRect(camRef.current, baseVb, wrapRect);
        const insideLens = pt.gx >= lens.x && pt.gx <= lens.x + lens.w && pt.gy >= lens.y && pt.gy <= lens.y + lens.h;
        const offsetX = insideLens ? (pt.gx - lens.cx) : 0;
        const offsetY = insideLens ? (pt.gy - lens.cy) : 0;
        mmDragRef.current = { pointerId: e.pointerId, offsetX, offsetY };
        setIsMinimapDragging(true);
        if (!insideLens) {
          centerOnGraphPoint(pt.gx, pt.gy, null, false);
        }
      };
      const onMinimapPointerMove = (e) => {
        if (!mmDragRef.current) return;
        e.stopPropagation();
        const rect = e.currentTarget.getBoundingClientRect?.();
        const pt = mapMinimapClickToGraphPoint(e.clientX, e.clientY, rect, baseVb, 5);
        if (!pt) return;
        const { offsetX, offsetY } = mmDragRef.current;
        centerOnGraphPoint(pt.gx - offsetX, pt.gy - offsetY, null, false);
      };
      const onMinimapPointerUp = (e) => {
        if (!mmDragRef.current) return;
        e.stopPropagation();
        try { e?.currentTarget?.releasePointerCapture?.(mmDragRef.current.pointerId); } catch {}
        mmDragRef.current = null;
        mmSuppressClickRef.current = true;
        setIsMinimapDragging(false);
      };

      const toneColor = (tone) => {
        switch (tone) {
          case 'accent':
          case 'info': return 'var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))';
          case 'success': return 'var(--dsw-alias-state-success-primary)';
          case 'warn': return 'var(--dsw-alias-state-warn-primary)';
          case 'error': return 'var(--dsw-alias-state-error-primary)';
          default: return 'var(--dsw-alias-border-l2)';
        }
      };

      const edgeColor = (edge) => {
        if (edge.kind === 'blocker') return 'var(--dsw-alias-state-error-primary)';
        if (edge.kind === 'intervention') return 'var(--dsw-alias-state-warn-primary)';
        if (edge.active) return 'var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))';
        if (edge.kind === 'merge') return 'var(--dsw-alias-label-secondary)';
        return 'var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))';
      };

      const vbStr = cameraVb
        ? `${cameraVb.x.toFixed(1)} ${cameraVb.y.toFixed(1)} ${cameraVb.w.toFixed(1)} ${cameraVb.h.toFixed(1)}`
        : `${vbLeft} ${vbTop} ${vbWidth} ${vbHeight}`;
      const viewportTransform = formatCameraTransform(camRef.current, centerX, centerY) || undefined;
      const initialLens = computeMinimapViewportRect(camRef.current, baseVb, canvasWrapRef.current?.getBoundingClientRect?.() ?? null);

      const isPlanning = run?.status === 'planning';

      return h('div', {
        ref: canvasWrapRef,
        className: `af-canvas-wrap${isPanning ? ' is-panning' : ''}`,
        tabIndex: 0,
        role: 'region',
        'aria-label': t('tabs.graph'),
        onKeyDown: onCanvasKeyDown,
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: onPointerUp,
      },
      // Live Planning Card (full overlay when no graph yet; calm floating strip when replanning)
      isPlanning
        ? h(PlanningCanvasCard, {
            run,
            liveProgress,
            floating: nodes.length > 0,
            onStop,
            stopping,
            t,
          })
        : null,

      // Top-left Flow Observer badge & checkpoint popover (when checkpoints exist)
      observerLog.length > 0
        ? h('div', { className: 'af-observer-dock', 'data-af-interactive': 'true' },
            (() => {
              const latest = observerLog.at(-1);
              const actTone = latest?.action === 'insert_stage' ? 'accent'
                : latest?.action === 'flag_warning' ? 'warn'
                : latest?.action === 'inject_guidance' ? 'info'
                : 'success';
              return h(Fragment, null,
                h('button', {
                  type: 'button',
                  className: 'af-observer-pill',
                  'aria-expanded': showObserver,
                  onClick: () => setShowObserver(v => !v),
                },
                h(SmallIcon, { kind: 'shield', size: 13 }),
                h('span', null, tpl(t('canvas.observerLabel'), { n: observerLog.length })),
                latest?.action
                  ? h('span', { className: `af-badge af-tone-${actTone}` },
                      t(`canvas.observerAction.${latest.action}`) !== `canvas.observerAction.${latest.action}`
                        ? t(`canvas.observerAction.${latest.action}`)
                        : latest.action)
                  : null),
                showObserver
                  ? h('div', { className: 'af-observer-pop' },
                      h('div', { className: 'af-row-between' },
                        h('strong', { style: { fontSize: 12 } }, t('canvas.observerTitle')),
                        h('button', {
                          type: 'button', className: 'af-icon-btn af-icon-btn-xs',
                          'aria-label': t('common.close'),
                          onClick: () => setShowObserver(false),
                        }, h(SmallIcon, { kind: 'close', size: 12 }))),
                      h('div', { className: 'af-field-hint' }, t('canvas.observerAntiPaper')),
                      ...[...observerLog].reverse().slice(0, 8).map((cp, idx) => {
                        const cpTone = cp.action === 'insert_stage' ? 'accent'
                          : cp.action === 'flag_warning' ? 'warn'
                          : cp.action === 'inject_guidance' ? 'info'
                          : 'success';
                        const actionKey = `canvas.observerAction.${cp.action || 'ok'}`;
                        return h('div', { key: cp.id || `obs-${idx}`, className: 'af-subpanel', style: { gap: 4, padding: '7px 9px' } },
                          h('div', { className: 'af-row-between', style: { gap: 6 } },
                            h('span', { className: `af-badge af-tone-${cpTone}` }, t(actionKey) !== actionKey ? t(actionKey) : cp.action),
                            h('span', { className: 'af-field-hint' }, cp.at ? new Date(cp.at).toLocaleTimeString() : '')),
                          h('div', { style: { fontSize: 11.5, lineHeight: 1.45 } }, cp.summary || ''),
                          cp.warning ? h('div', { className: 'af-badge af-tone-warn', style: { whiteSpace: 'normal' } }, cp.warning) : null);
                      }))
                  : null);
            })())
        : null,

      // Top-right glass controls (Escalations toggle + Focus Active + Zoom 0.25..3.0 / Fit)
      nodes.length > 0
        ? h('div', { className: 'af-canvas-tools', 'data-af-interactive': 'true' },
            escalationEdges.length > 0
              ? h('button', {
                  type: 'button',
                  className: `af-chip-btn${showEscalations ? ' is-active' : ''}`,
                  'aria-pressed': showEscalations,
                  title: t('canvas.escalationsHint'),
                  onClick: () => setShowEscalations(v => !v),
                }, tpl(t('canvas.escalations'), { n: escalationEdges.length }))
              : null,
            h('button', {
              type: 'button',
              className: 'af-icon-btn af-icon-btn-xs',
              title: t('canvas.focusActive'),
              'aria-label': t('canvas.focusActive'),
              onClick: focusActiveNode,
            }, h(SmallIcon, { kind: 'target', size: 13 })),
            h('button', { type: 'button', className: 'af-icon-btn af-icon-btn-xs', title: t('controls.zoomIn'), 'aria-label': t('controls.zoomIn'), onClick: () => zoomByStep(1.22) }, h(SmallIcon, { kind: 'plus', size: 13 })),
            h('button', {
              ref: zoomBadgeRef,
              type: 'button',
              className: 'af-zoom-pill',
              title: t('canvas.zoomResetHint'),
              onClick: resetView,
            }, `${Math.round((camRef.current.zoom ?? 1) * 100)}%`),
            h('button', { type: 'button', className: 'af-icon-btn af-icon-btn-xs', title: t('controls.zoomOut'), 'aria-label': t('controls.zoomOut'), onClick: () => zoomByStep(1 / 1.22) }, h(SmallIcon, { kind: 'minus', size: 13 })),
            h('button', { type: 'button', className: 'af-icon-btn af-icon-btn-xs', title: t('controls.fit'), 'aria-label': t('controls.fit'), onClick: resetView }, h(SmallIcon, { kind: 'fit', size: 13 })))
        : null,

      // Interactive Drag-to-Fly Minimap Overlay for Large Graphs (>= 8 nodes)
      nodes.length >= 8
        ? h('div', {
            className: `af-minimap${isMinimapDragging ? ' is-dragging' : ''}`,
            'data-af-interactive': 'true',
            title: t('canvas.minimap'),
            onPointerDown: onMinimapPointerDown,
            onPointerMove: onMinimapPointerMove,
            onPointerUp: onMinimapPointerUp,
            onPointerCancel: onMinimapPointerUp,
            onClick: (e) => {
              // Suppress click immediately following a drag-to-fly release so camera never snaps back!
              if (mmSuppressClickRef.current) {
                mmSuppressClickRef.current = false;
                return;
              }
              if (mmDragRef.current) return;
              const rect = e.currentTarget.getBoundingClientRect?.();
              const pt = mapMinimapClickToGraphPoint(e.clientX, e.clientY, rect, baseVb, 5);
              if (pt) centerOnGraphPoint(pt.gx, pt.gy, null, true);
            },
          },
          h('svg', {
            width: '100%',
            height: '100%',
            viewBox: `${vbLeft} ${vbTop} ${vbWidth} ${vbHeight}`,
            preserveAspectRatio: 'xMidYMid meet',
            style: { pointerEvents: 'none' },
          },
          nodes.map((node) => {
            const p = routed.positions.get(node.id);
            if (!p) return null;
            const tone = STATUS_TONE[node.status] ?? 'neutral';
            return h('rect', {
              key: `mm-${node.id}`,
              x: p.x,
              y: p.y,
              width: p.w,
              height: p.h,
              rx: 18,
              fill: tone === 'neutral' ? 'var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))' : toneColor(tone),
              fillOpacity: selected?.kind === 'node' && selected.id === node.id ? 1 : 0.72,
            });
          }),
          // Live aspect-accurate viewport lens updated directly in rAF
          h('rect', {
            ref: mmLensRef,
            x: initialLens.x,
            y: initialLens.y,
            width: initialLens.w,
            height: initialLens.h,
            rx: 14,
            fill: 'color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 12%,transparent)',
            stroke: toneColor('accent'),
            strokeWidth: Math.max(12, routed.bounds.width * 0.008),
            strokeOpacity: 0.78,
          })))
        : null,

      nodes.length > 0
        ? h('svg', {
            width: '100%',
            height: '100%',
            viewBox: vbStr,
            style: { display: 'block' },
          },
          h('defs', null,
            ['default', 'accent', 'warn', 'error'].map(id =>
              h('marker', {
                key: id,
                id: `${svgUid}-arrow-${id}`,
                viewBox: '0 0 10 10',
                refX: 8.5,
                refY: 5,
                markerWidth: 6,
                markerHeight: 6,
                orient: 'auto-start-reverse',
              }, h('path', {
                d: 'M 0 1.2 L 9.5 5 L 0 8.8 z',
                fill: id === 'accent' ? 'var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill))'
                  : id === 'warn' ? 'var(--dsw-alias-state-warn-primary)'
                  : id === 'error' ? 'var(--dsw-alias-state-error-primary)'
                  : 'var(--dsw-alias-label-tertiary)',
              }))),
            // Per-node clipPaths (scoped per canvas instance so Right Dock & Full Studio never collide!)
            nodes.map((node) => {
              const pos = routed.positions.get(node.id);
              if (!pos) return null;
              const safeId = `${svgUid}-clip-${node.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
              return h('clipPath', { key: safeId, id: safeId },
                h('rect', { x: 0, y: 0, width: pos.w, height: pos.h, rx: 11 }));
            })),

          h('g', { ref: viewportGroupRef, transform: viewportTransform },
            // Subtle LR Tier Column Labels in dedicated top band above all routed edges & pills
            tierHeaders.map(th =>
              h('text', {
                key: th.key,
                x: th.x,
                y: th.y,
                textAnchor: 'middle',
                dominantBaseline: 'central',
                fontSize: 10,
                fontWeight: 600,
                letterSpacing: '0.06em',
                fill: 'var(--dsw-alias-label-tertiary)',
                style: { textTransform: 'uppercase', pointerEvents: 'none' },
              }, th.label)),

            // Edges layer (filtered cleanly at render time so geometry stays 100% rock-steady on hover/select)
            routed.edges.filter(item => visibleEdgeIds.has(item.id)).map((item) => {
              const edge = item.edge;
              const color = edgeColor(edge);
              const markerKey = edge.kind === 'blocker' ? 'error'
                : edge.kind === 'intervention' ? 'warn'
                : edge.active ? 'accent' : 'default';
              const isSelected = selected?.kind === 'edge' && selected.id === edge.id;
              const isActive = edge.active === true;
              const revealAt = revealTimeline.edgeRevealMs.get(edge.id) ?? 0;
              const revealed = revealElapsed >= revealAt;
              const isRevealing = Number.isFinite(revealElapsed);

              return h('g', {
                key: edge.id,
                'data-af-interactive': 'true',
                style: { cursor: 'pointer' },
                onClick: () => onSelect({ kind: 'edge', id: edge.id }),
              },
              h('path', { d: item.d, fill: 'none', stroke: 'transparent', strokeWidth: 14 }),
              h('path', {
                d: item.d,
                fill: 'none',
                stroke: color,
                strokeWidth: isSelected ? 2.2 : (isActive ? 1.9 : 1.3),
                strokeOpacity: revealed ? (isActive || isSelected ? 0.96 : 0.62) : 0,
                strokeDasharray: isRevealing ? '1' : (edge.kind === 'blocker' || edge.kind === 'intervention' ? '5 4' : undefined),
                strokeDashoffset: isRevealing ? (revealed ? 0 : 1) : undefined,
                pathLength: isRevealing ? 1 : undefined,
                className: [
                  isRevealing ? 'af-reveal-edge' : '',
                  // ZERO leaked animations: animate ONLY when edge.active === true!
                  !isRevealing && isActive ? 'af-edge-active-flow' : '',
                ].filter(Boolean).join(' '),
                markerEnd: revealed ? `url(#${svgUid}-arrow-${markerKey})` : undefined,
              }),
              // Traveling calm pulse dot ONLY when edge.active === true and motion allowed
              !prefersReducedMotion && !isRevealing && isActive
                ? h('circle', { r: 3.1, fill: color },
                    h('animateMotion', { dur: '1.5s', repeatCount: 'indefinite', path: item.d }))
                : null,
              // Legible rounded pill edge label
              item.labelText && revealed
                ? h('g', { style: { pointerEvents: 'none' } },
                    h('rect', {
                      x: item.lx - item.labelW / 2,
                      y: item.ly - item.labelH / 2,
                      width: item.labelW,
                      height: item.labelH,
                      rx: 8,
                      fill: 'var(--dsw-alias-bg-base)',
                      stroke: isSelected ? color : 'var(--dsw-alias-border-l2)',
                      strokeWidth: 1,
                    }),
                    h('text', {
                      x: item.lx,
                      y: item.ly,
                      textAnchor: 'middle',
                      dominantBaseline: 'central',
                      fontSize: 9.8,
                      fontWeight: 500,
                      fill: isActive || edge.kind === 'blocker' || edge.kind === 'intervention' ? color : 'var(--dsw-alias-label-secondary)',
                    }, item.labelText))
                : null);
            }),

            // Nodes layer (clean calm card anatomy, 2-line titles, built-in Ralph footer)
            nodes.map((node) => {
              const pos = routed.positions.get(node.id);
              if (!pos) return null;
              const meta = ROLE_META[node.role] ?? ROLE_META.custom;
              const isSelected = selected?.kind === 'node' && selected.id === node.id;
              const isRunning = node.status === 'running';
              const isBlocked = node.status === 'blocked' || node.status === 'failed';
              const isCompleted = node.status === 'completed';
              const isWaiting = node.status === 'waiting-user' || node.status === 'paused';

              const stroke = isSelected
                ? toneColor('accent')
                : isRunning
                  ? toneColor('accent')
                  : isCompleted
                    ? toneColor('success')
                    : isBlocked
                      ? toneColor('error')
                      : isWaiting
                        ? toneColor('warn')
                        : 'var(--dsw-alias-border-l2)';

              const cardFill = isBlocked
                ? 'color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1)))'
                : isRunning
                  ? 'color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-button-info-fill)) 4%,var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1)))'
                  : 'var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1))';

              const maxLineChars = orientation === 'LR' ? 27 : 24;
              const titleLines = wrapNodeTitle(node.title, maxLineChars, 2);
              const attempts = node.attempts ?? [];
              const modelLabel = `${node.route?.model || node.route?.provider || t('common.effortAuto')}${node.route?.reasoningEffort && node.route.reasoningEffort !== 'auto' ? ` · ${node.route.reasoningEffort}` : ''}`;

              // Live phase metadata (leaf timer ticks only on active running nodes -> 0 full-SVG 1Hz re-renders!)
              const cp = node.currentPhase;
              const phaseKey = cp?.phase ? `phase.${cp.phase}` : 'phase.worker';
              const phaseStarted = cp?.startedAt ?? cp?.updatedAt ?? attempts.at(-1)?.startedAt ?? null;
              const roundPart = cp?.maxRounds > 1 ? ` · ${tpl(t('phase.roundShort'), { round: cp.round ?? 1, max: cp.maxRounds })}` : '';

              // Ralph footer summary
              const ralphEnabled = Boolean(node.ralph?.enabled);
              const maxRounds = node.ralph?.maxRounds ?? 3;
              const currentRounds = Math.min(maxRounds, attempts.length);
              const criticShort = truncate(node.ralph?.criticRoute?.model || node.ralph?.criticRoute?.provider || t('role.critic'), 16);
              const ralphRatio = maxRounds > 0 ? Math.min(1, currentRounds / maxRounds) : 0;
              const isCriticActive = isRunning && cp?.phase === 'critic';

              const safeClipId = `${svgUid}-clip-${node.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
              const revealAt = revealTimeline.nodeRevealMs.get(node.id) ?? 0;
              const revealed = revealElapsed >= revealAt;

              const modelY = titleLines.length > 1 ? 52 : 42;
              const phaseY = titleLines.length > 1 ? 68 : 60;
              const footerLineY = pos.h - 24;
              const footerTextY = pos.h - 9;

              const lastFailover = Array.isArray(node.failoverHistory) && node.failoverHistory.length > 0
                ? node.failoverHistory[node.failoverHistory.length - 1]
                : null;
              const failoverTag = lastFailover
                ? `↻ ${lastFailover.effortCompensation?.steps > 0 ? `${lastFailover.effortCompensation.to} ↑` : t('failover.autoContinued')}`
                : '';

              return h('g', {
                key: node.id,
                className: 'af-node-g',
                transform: `translate(${pos.x}, ${pos.y})`,
                'data-af-interactive': 'true',
                tabIndex: 0,
                role: 'button',
                'aria-label': `${node.title} (${statusLabel(node.status, t)})`,
                style: { cursor: 'pointer' },
                onMouseEnter: () => setHoveredNodeId(node.id),
                onMouseLeave: () => setHoveredNodeId(cur => (cur === node.id ? null : cur)),
                onClick: () => onSelect({ kind: 'node', id: node.id }),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    onSelect({ kind: 'node', id: node.id });
                  }
                },
              },
              h('title', null, `${node.title}${failoverTag ? ` — ${failoverTag}` : ''}`),

              h('g', {
                className: 'af-reveal-node',
                style: {
                  opacity: revealed ? 1 : 0,
                  transform: revealed ? 'scale(1)' : 'scale(0.92)',
                },
              },
              // Pulsing ring ONLY when node is actively running
              isRunning
                ? h('rect', {
                    x: -3, y: -3, width: pos.w + 6, height: pos.h + 6, rx: 13,
                    fill: 'none', stroke: toneColor('accent'), className: 'af-node-active-ring',
                  })
                : null,

              // Calm card surface
              h('rect', {
                className: 'af-node-box',
                x: 0, y: 0, width: pos.w, height: pos.h, rx: 11,
                fill: cardFill,
                stroke,
                strokeWidth: isSelected ? 1.9 : (isRunning ? 1.6 : 1),
              }),

              // Clipped interior
              h('g', { clipPath: `url(#${safeClipId})` },
                // Subtle top-right SINGLE status glyph/dot
                isCompleted
                  ? h('text', {
                      x: pos.w - 14, y: 18, textAnchor: 'middle', fontSize: 12, fontWeight: 700,
                      fill: toneColor('success'),
                    }, '✓')
                  : isBlocked
                    ? h('text', {
                        x: pos.w - 14, y: 18, textAnchor: 'middle', fontSize: 12, fontWeight: 700,
                        fill: toneColor('error'),
                      }, '!')
                    : h('circle', {
                        cx: pos.w - 14, cy: 15, r: 4,
                        fill: isRunning ? toneColor('accent') : isWaiting ? toneColor('warn') : 'none',
                        stroke: isRunning || isWaiting ? 'none' : 'var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))',
                        strokeWidth: 1.4,
                      }),

                // 1–2 line wrapped Title + Role glyph
                h('text', {
                  x: 12, y: 19, fontSize: 12, fontWeight: 600,
                  fill: 'var(--dsw-alias-label-primary)',
                }, `${meta.glyph} ${titleLines[0]}`),
                titleLines[1]
                  ? h('text', {
                      x: 24, y: 34, fontSize: 11.8, fontWeight: 600,
                      fill: 'var(--dsw-alias-label-primary)',
                    }, titleLines[1])
                  : null,

                // Model · Effort monospace row
                h('text', {
                  x: 12, y: modelY, fontSize: 10.3,
                  fontFamily: 'var(--dsw-font-mono,ui-monospace,monospace)',
                  fill: 'var(--dsw-alias-label-secondary)',
                }, truncate(modelLabel, orientation === 'LR' ? 32 : 29)),

                // Active nodes use the workspace clock, without a timer per node.
                isRunning
                  ? h(LiveNodePhaseCaption, {
                      now: nowTick,
                      x: 12,
                      y: phaseY,
                      phaseKey,
                      roundPart,
                      startedAt: phaseStarted,
                      maxChars: orientation === 'LR' ? 34 : 30,
                      fill: toneColor('accent'),
                      lang,
                      t,
                    })
                  : (failoverTag
                      ? h('text', {
                          x: 12,
                          y: phaseY,
                          fontSize: 9.8,
                          fontWeight: 500,
                          fill: toneColor('accent'),
                        }, truncate(failoverTag, orientation === 'LR' ? 32 : 28))
                      : null),

                // Bottom hairline divider
                h('line', {
                  x1: 10, y1: footerLineY, x2: pos.w - 10, y2: footerLineY,
                  stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1,
                }),

                // Footer: built-in Ralph Loop bar OR Role caption (clickable to focus critic)
                ralphEnabled
                  ? h('g', {
                      onClick: (e) => {
                        e.stopPropagation();
                        onSelect({ kind: 'node', id: node.id, focus: 'critic' });
                      },
                    },
                    h('text', {
                      x: 12, y: footerTextY, fontSize: 9.8,
                      fill: isCriticActive ? toneColor('warn') : 'var(--dsw-alias-label-tertiary)',
                    }, `↻ ${currentRounds}/${maxRounds} · ${criticShort}`),
                    // Subtle micro-progress bar on right of Ralph footer
                    h('rect', {
                      x: pos.w - 50, y: footerTextY - 6, width: 38, height: 4, rx: 2,
                      fill: 'var(--dsw-alias-bg-layer-2)',
                    }),
                    ralphRatio > 0
                      ? h('rect', {
                          x: pos.w - 50, y: footerTextY - 6, width: Math.max(4, Math.round(38 * ralphRatio)), height: 4, rx: 2,
                          fill: isCompleted ? toneColor('success') : isBlocked ? toneColor('error') : toneColor('accent'),
                        })
                      : null)
                  : h('g', null,
                      h('text', {
                        x: 12, y: footerTextY, fontSize: 9.8,
                        fill: 'var(--dsw-alias-label-tertiary)',
                      }, `${t(`role.${node.role}`)}${node.isolation === 'git-worktree' ? ` · ⎇ ${t('common.worktreeShort')}` : ''}`),
                      // Micro attempt dots on right if multiple attempts occurred
                      attempts.slice(-4).map((att, idx) =>
                        h('circle', {
                          key: att.attemptNumber,
                          cx: pos.w - 14 - (Math.min(attempts.length, 4) - 1 - idx) * 9,
                          cy: footerTextY - 3,
                          r: 2.8,
                          fill: att.status === 'passed' ? toneColor('success')
                            : att.status === 'running' ? toneColor('accent')
                            : att.status === 'changes-requested' ? toneColor('warn')
                            : toneColor('error'),
                        }))))));
            })))
        : null);
    }

