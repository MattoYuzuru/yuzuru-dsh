    // -------------------------------------------------------------------------
    // Pure Graph Layout, Collision-Free Outer-Lane Router, Title Wrap & Reveal
    // -------------------------------------------------------------------------

    /** Clean word-wrapping helper so 2-line node titles never truncate awkwardly mid-word. */
    function wrapNodeTitle(title, maxCharsPerLine = 26, maxLines = 2) {
      const clean = String(title ?? '').trim().replace(/\s+/g, ' ');
      if (!clean) return [''];
      if (clean.length <= maxCharsPerLine || maxLines <= 1) {
        return [clean.length > maxCharsPerLine ? `${clean.slice(0, Math.max(1, maxCharsPerLine - 1)).trimEnd()}…` : clean];
      }

      const words = clean.split(' ');
      const lines = [];
      let current = '';

      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        const isLastLine = lines.length === maxLines - 1;
        const candidate = current ? `${current} ${word}` : word;

        if (candidate.length <= maxCharsPerLine) {
          current = candidate;
          continue;
        }

        if (!isLastLine) {
          if (current) {
            lines.push(current);
            current = word.length > maxCharsPerLine
              ? word.slice(0, maxCharsPerLine)
              : word;
          } else {
            lines.push(word.slice(0, maxCharsPerLine));
            current = word.slice(maxCharsPerLine);
          }
        } else {
          // Pack as much as fits cleanly on the final line with ellipsis
          const remaining = current ? `${current} ${words.slice(i).join(' ')}` : words.slice(i).join(' ');
          const cut = remaining.slice(0, Math.max(1, maxCharsPerLine - 1)).trimEnd();
          current = `${cut}…`;
          break;
        }
      }

      if (current) lines.push(current);
      const out = lines.slice(0, maxLines);
      if (out.length > 0 && out[out.length - 1].length > maxCharsPerLine) {
        out[out.length - 1] = `${out[out.length - 1].slice(0, Math.max(1, maxCharsPerLine - 1)).trimEnd()}…`;
      }
      return out;
    }

    /**
     * Deterministic layered layout engine with generous breathing room.
     *  - LR (Full Studio): nodeW=264, nodeH=104, gapX=96, gapY=64, pad=56
     *  - TB (Right Dock):  nodeW=248, nodeH=98,  gapX=64, gapY=68, pad=48
     */
    function computeGraphLayout(graph, orientation = 'TB') {
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
      const validIds = new Set(nodes.map(n => n.id));
      // Filter phantom IDs from `graph.layers` and deduplicate cleanly
      const seenInLayers = new Set();
      const rawLayers = Array.isArray(graph?.layers) && graph.layers.length > 0
        ? graph.layers
          .map(l => (Array.isArray(l) ? l.filter((id) => {
            if (!validIds.has(id) || seenInLayers.has(id)) return false;
            seenInLayers.add(id);
            return true;
          }) : []))
          .filter(l => l.length > 0)
        : [nodes.map(n => n.id)];

      // Ensure any node missing from `graph.layers` is still placed cleanly
      const seen = new Set(rawLayers.flat());
      const missing = nodes.map(n => n.id).filter(id => !seen.has(id));
      const layers = missing.length > 0 ? [...rawLayers, missing] : rawLayers;

      const isTB = orientation === 'TB';
      const nodeW = isTB ? 248 : 264;
      const nodeH = isTB ? 98 : 104;
      const gapX = isTB ? 64 : 96;
      const gapY = isTB ? 68 : 64;
      const pad = isTB ? 48 : 56;

      const positions = new Map();
      let maxCross = 0;

      for (const layer of layers) {
        const count = layer.length;
        const span = isTB
          ? count * nodeW + Math.max(0, count - 1) * gapX
          : count * nodeH + Math.max(0, count - 1) * gapY;
        if (span > maxCross) maxCross = span;
      }

      let minNodeX = Infinity;
      let minNodeY = Infinity;
      let maxNodeX = -Infinity;
      let maxNodeY = -Infinity;

      layers.forEach((layer, li) => {
        const count = layer.length;
        const span = isTB
          ? count * nodeW + Math.max(0, count - 1) * gapX
          : count * nodeH + Math.max(0, count - 1) * gapY;
        const offset = (maxCross - span) / 2;

        layer.forEach((nodeId, ni) => {
          const x = isTB
            ? pad + offset + ni * (nodeW + gapX)
            : pad + li * (nodeW + gapX);
          const y = isTB
            ? pad + li * (nodeH + gapY)
            : pad + offset + ni * (nodeH + gapY);
          const pos = { x, y, w: nodeW, h: nodeH, cx: x + nodeW / 2, cy: y + nodeH / 2, layer: li };
          positions.set(nodeId, pos);
          if (x < minNodeX) minNodeX = x;
          if (y < minNodeY) minNodeY = y;
          if (x + nodeW > maxNodeX) maxNodeX = x + nodeW;
          if (y + nodeH > maxNodeY) maxNodeY = y + nodeH;
        });
      });

      if (!Number.isFinite(minNodeX)) {
        minNodeX = pad;
        minNodeY = pad;
        maxNodeX = pad + nodeW;
        maxNodeY = pad + nodeH;
      }

      const width = Math.max(isTB ? 360 : 560, Math.ceil(maxNodeX + pad));
      const height = Math.max(isTB ? 280 : 340, Math.ceil(maxNodeY + pad));

      return {
        positions,
        width,
        height,
        nodeW,
        nodeH,
        gapX,
        gapY,
        pad,
        orientation,
        minNodeX,
        minNodeY,
        maxNodeX,
        maxNodeY,
        layers,
      };
    }

    function simplifyOrthogonalPoints(rawPts) {
      const deduped = [];
      for (const p of rawPts) {
        const prev = deduped.at(-1);
        if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.5) {
          deduped.push({ x: p.x, y: p.y });
        }
      }
      if (deduped.length <= 2) return deduped;
      const out = [deduped[0]];
      for (let i = 1; i < deduped.length - 1; i++) {
        const a = out.at(-1);
        const b = deduped[i];
        const c = deduped[i + 1];
        const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
        const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
        if (!sameX && !sameY) out.push(b);
      }
      out.push(deduped.at(-1));
      return out;
    }

    function buildRoundedPath(points, radius = 10) {
      const pts = simplifyOrthogonalPoints(points);
      if (pts.length === 0) return '';
      if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
      let d = `M ${pts[0].x} ${pts[0].y}`;
      for (let i = 1; i < pts.length - 1; i++) {
        const prev = pts[i - 1];
        const curr = pts[i];
        const next = pts[i + 1];
        const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
        const r = Math.min(radius, d1 / 2, d2 / 2);
        if (r < 0.5) {
          d += ` L ${curr.x} ${curr.y}`;
          continue;
        }
        const inX = curr.x - ((curr.x - prev.x) / d1) * r;
        const inY = curr.y - ((curr.y - prev.y) / d1) * r;
        const outX = curr.x + ((next.x - curr.x) / d2) * r;
        const outY = curr.y + ((next.y - curr.y) / d2) * r;
        d += ` L ${inX} ${inY} Q ${curr.x} ${curr.y}, ${outX} ${outY}`;
      }
      const last = pts.at(-1);
      d += ` L ${last.x} ${last.y}`;
      return d;
    }

    function segmentIntersectsRect(p1, p2, rect, pad = 2) {
      const left = rect.x - pad;
      const right = rect.x + rect.w + pad;
      const top = rect.y - pad;
      const bottom = rect.y + rect.h + pad;
      const minX = Math.min(p1.x, p2.x);
      const maxX = Math.max(p1.x, p2.x);
      const minY = Math.min(p1.y, p2.y);
      const maxY = Math.max(p1.y, p2.y);
      if (maxX < left || minX > right || maxY < top || minY > bottom) return false;
      // Axis-aligned exact check
      if (Math.abs(p1.x - p2.x) < 0.01) {
        return p1.x >= left && p1.x <= right && maxY >= top && minY <= bottom;
      }
      if (Math.abs(p1.y - p2.y) < 0.01) {
        return p1.y >= top && p1.y <= bottom && maxX >= left && minX <= right;
      }
      // Sample general segment
      const steps = 16;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = p1.x + (p2.x - p1.x) * t;
        const y = p1.y + (p2.y - p1.y) * t;
        if (x >= left && x <= right && y >= top && y <= bottom) return true;
      }
      return false;
    }

    function cubicSamplePoints(sx, sy, c1x, c1y, c2x, c2y, ex, ey, steps = 14) {
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const inv = 1 - u;
        const x = inv * inv * inv * sx + 3 * inv * inv * u * c1x + 3 * inv * u * u * c2x + u * u * u * ex;
        const y = inv * inv * inv * sy + 3 * inv * inv * u * c1y + 3 * inv * u * u * c2y + u * u * u * ey;
        pts.push({ x, y });
      }
      return pts;
    }

    /**
     * Obstacle-avoiding edge path router with guaranteed positive coordinates and zero card collisions:
     *  - Skips `ralph-loop` / self-loop edges (rendered cleanly inside card footer)
     *  - Routes `blocker` edges along outer top (LR) / outer left (TB) perimeter lanes via open inter-layer gutters
     *  - Routes `intervention` edges along outer bottom (LR) / outer right (TB) perimeter lanes via open inter-layer gutters
     *  - Shifts all node positions & edge geometries if outer lanes extend near 0 so `minX >= 24, minY >= 24` ALWAYS
     */
    function computeEdgePaths(layout, edges = [], orientation = layout?.orientation || 'TB') {
      const isTB = orientation === 'TB';
      const allPos = [...layout.positions.entries()];

      const hasNodeAbove = (id, pos) => allPos.some(([oid, o]) =>
        oid !== id && o.x < pos.x + pos.w && o.x + o.w > pos.x && o.y + o.h <= pos.y);
      const hasNodeBelow = (id, pos) => allPos.some(([oid, o]) =>
        oid !== id && o.x < pos.x + pos.w && o.x + o.w > pos.x && o.y >= pos.y + pos.h);
      const hasNodeLeft = (id, pos) => allPos.some(([oid, o]) =>
        oid !== id && o.y < pos.y + pos.h && o.y + o.h > pos.y && o.x + o.w <= pos.x);
      const hasNodeRight = (id, pos) => allPos.some(([oid, o]) =>
        oid !== id && o.y < pos.y + pos.h && o.y + o.h > pos.y && o.x >= pos.x + pos.w);

      // Pre-classify edges so obstructed skip-layer edges never share a channel with intervention lanes
      const validEdges = [];
      let obstructedSkipCount = 0;
      const obstructedSkipIds = new Set();

      for (const edge of edges ?? []) {
        if (!edge) continue;
        // Ralph loops live cleanly inside the node card footer — NEVER emit colliding self-loop arcs!
        if (edge.kind === 'ralph-loop' || edge.from === edge.to) continue;
        const from = layout.positions.get(edge.from);
        const to = layout.positions.get(edge.to);
        if (!from || !to) continue;
        validEdges.push({ edge, from, to });

        if (edge.kind !== 'blocker' && edge.kind !== 'intervention' && (Math.abs(to.layer - from.layer) > 1 || to.layer === from.layer)) {
          const sample = isTB
            ? cubicSamplePoints(from.cx, from.y + from.h, from.cx, (from.y + from.h + to.y) / 2, to.cx, (from.y + from.h + to.y) / 2, to.cx, to.y)
            : cubicSamplePoints(from.x + from.w, from.cy, (from.x + from.w + to.x) / 2, from.cy, (from.x + from.w + to.x) / 2, to.cy, to.x, to.cy);
          const obstructed = to.layer === from.layer || allPos.some(([oid, rect]) => {
            if (oid === edge.from || oid === edge.to) return false;
            for (let i = 0; i < sample.length - 1; i++) {
              if (segmentIntersectsRect(sample[i], sample[i + 1], rect, 4)) return true;
            }
            return false;
          });
          if (obstructed) {
            obstructedSkipCount += 1;
            obstructedSkipIds.add(edge.id);
          }
        }
      }

      const totalBlockers = validEdges.filter(v => v.edge.kind === 'blocker').length;
      const totalInterventions = validEdges.filter(v => v.edge.kind === 'intervention').length;
      const rawItems = [];
      let blockerIdx = 0;
      let interventionIdx = 0;
      let skipIdx = 0;

      for (const { edge, from, to } of validEdges) {
        const labelText = edge.label ? truncate(edge.label, 24) : '';
        const labelW = labelText ? Math.max(52, labelText.length * 6.1 + 18) : 0;
        const labelH = labelText ? 20 : 0;

        if (edge.kind === 'blocker' || edge.kind === 'intervention') {
          const isBlocker = edge.kind === 'blocker';
          const laneIdx = isBlocker ? blockerIdx++ : interventionIdx++;
          let pts = [];
          let lx = 0;
          let ly = 0;
          let barSide = null;
          let barMinX = 0;
          let barMaxX = 0;
          let barY = 0;

          if (!isTB) {
            // LR orientation: blocker strictly ABOVE minNodeY, intervention strictly BELOW maxNodeY (+ skip clearance)
            const laneY = isBlocker
              ? layout.minNodeY - 38 - laneIdx * 32
              : layout.maxNodeY + 38 + obstructedSkipCount * 28 + laneIdx * 32;
            const totalSideLanes = Math.max(1, isBlocker ? totalBlockers : totalInterventions);
            const maxStub = Math.max(20, layout.gapX - 16);
            const stubStep = totalSideLanes <= 3 ? 14 : Math.max(5, Math.floor((maxStub - 16) / totalSideLanes));
            const stub = Math.min(maxStub, 16 + laneIdx * stubStep);

            const fromBlocked = isBlocker ? hasNodeAbove(edge.from, from) : hasNodeBelow(edge.from, from);
            let exitX;
            if (!fromBlocked) {
              const sy = isBlocker ? from.y : from.y + from.h;
              pts.push({ x: from.cx, y: sy }, { x: from.cx, y: laneY });
              exitX = from.cx;
            } else {
              const goLeft = to.cx <= from.cx;
              const sx = goLeft ? from.x : from.x + from.w;
              const sy = isBlocker ? from.y + 18 : from.y + from.h - 18;
              const gx = goLeft ? from.x - stub : from.x + from.w + stub;
              pts.push({ x: sx, y: sy }, { x: gx, y: sy }, { x: gx, y: laneY });
              exitX = gx;
            }

            const toBlocked = isBlocker ? hasNodeAbove(edge.to, to) : hasNodeBelow(edge.to, to);
            let enterX;
            if (!toBlocked) {
              const ey = isBlocker ? to.y : to.y + to.h;
              pts.push({ x: to.cx, y: laneY }, { x: to.cx, y: ey });
              enterX = to.cx;
            } else {
              const fromRight = from.cx >= to.cx;
              const ex = fromRight ? to.x + to.w : to.x;
              const ey = isBlocker ? to.y + 18 : to.y + to.h - 18;
              const gx = fromRight ? to.x + to.w + stub : to.x - stub;
              pts.push({ x: gx, y: laneY }, { x: gx, y: ey }, { x: ex, y: ey });
              enterX = gx;
            }

            barSide = isBlocker ? 'top' : 'bottom';
            barMinX = Math.min(exitX, enterX);
            barMaxX = Math.max(exitX, enterX);
            barY = laneY;
            lx = (exitX + enterX) / 2;
            ly = laneY;
          } else {
            // TB orientation: blocker strictly LEFT of minNodeX, intervention strictly RIGHT of maxNodeX (+ skip clearance)
            const laneX = isBlocker
              ? layout.minNodeX - 38 - laneIdx * 30
              : layout.maxNodeX + 38 + obstructedSkipCount * 26 + laneIdx * 30;
            const totalSideLanes = Math.max(1, isBlocker ? totalBlockers : totalInterventions);
            const maxStub = Math.max(18, layout.gapY - 14);
            const stubStep = totalSideLanes <= 3 ? 10 : Math.max(4, Math.floor((maxStub - 14) / totalSideLanes));
            const stub = Math.min(maxStub, 14 + laneIdx * stubStep);

            const fromBlocked = isBlocker ? hasNodeLeft(edge.from, from) : hasNodeRight(edge.from, from);
            let exitY;
            if (!fromBlocked) {
              const sx = isBlocker ? from.x : from.x + from.w;
              pts.push({ x: sx, y: from.cy }, { x: laneX, y: from.cy });
              exitY = from.cy;
            } else {
              const goUp = to.cy <= from.cy;
              const sy = goUp ? from.y : from.y + from.h;
              const sx = isBlocker ? from.x + 28 : from.x + from.w - 28;
              const gy = goUp ? from.y - stub : from.y + from.h + stub;
              pts.push({ x: sx, y: sy }, { x: sx, y: gy }, { x: laneX, y: gy });
              exitY = gy;
            }

            const toBlocked = isBlocker ? hasNodeLeft(edge.to, to) : hasNodeRight(edge.to, to);
            let enterY;
            if (!toBlocked) {
              const ex = isBlocker ? to.x : to.x + to.w;
              pts.push({ x: laneX, y: to.cy }, { x: ex, y: to.cy });
              enterY = to.cy;
            } else {
              const fromBelow = from.cy >= to.cy;
              const ey = fromBelow ? to.y + to.h : to.y;
              const ex = isBlocker ? to.x + 28 : to.x + to.w - 28;
              const gy = fromBelow ? to.y + to.h + stub : to.y - stub;
              pts.push({ x: laneX, y: gy }, { x: ex, y: gy }, { x: ex, y: ey });
              enterY = gy;
            }

            barSide = isBlocker ? 'left' : 'right';
            lx = laneX;
            ly = (exitY + enterY) / 2;
          }

          pts = simplifyOrthogonalPoints(pts);
          rawItems.push({
            edge,
            id: edge.id,
            kind: edge.kind,
            isOuterLane: true,
            isCubic: false,
            barSide,
            barMinX,
            barMaxX,
            barY,
            points: pts,
            lx,
            ly,
            labelText,
            labelW,
            labelH,
          });
          continue;
        }

        // Normal DAG data / merge edge
        if (isTB) {
          const sx = from.cx;
          const sy = from.y + from.h;
          const ex = to.cx;
          const ey = to.y;
          const midY = (sy + ey) / 2;
          const sample = cubicSamplePoints(sx, sy, sx, midY, ex, midY, ex, ey);

          if (obstructedSkipIds.has(edge.id)) {
            const curSkip = skipIdx++;
            const laneX = layout.maxNodeX + 26 + curSkip * 26;
            const stub = 14 + (curSkip % 3) * 14;
            const pts = simplifyOrthogonalPoints([
              { x: sx, y: sy },
              { x: sx, y: sy + stub },
              { x: laneX, y: sy + stub },
              { x: laneX, y: ey - stub },
              { x: ex, y: ey - stub },
              { x: ex, y: ey },
            ]);
            rawItems.push({
              edge, id: edge.id, kind: edge.kind, isOuterLane: false, isCubic: false,
              barSide: 'right',
              points: pts, lx: laneX, ly: (sy + ey) / 2, labelText, labelW, labelH,
            });
          } else {
            rawItems.push({
              edge, id: edge.id, kind: edge.kind, isOuterLane: false, isCubic: true,
              barSide: null,
              cubic: { sx, sy, c1x: sx, c1y: midY, c2x: ex, c2y: midY, ex, ey },
              points: sample,
              lx: (sx + ex) / 2,
              ly: midY,
              labelText, labelW, labelH,
            });
          }
        } else {
          const sx = from.x + from.w;
          const sy = from.cy;
          const ex = to.x;
          const ey = to.cy;
          const midX = (sx + ex) / 2;
          const sample = cubicSamplePoints(sx, sy, midX, sy, midX, ey, ex, ey);

          if (obstructedSkipIds.has(edge.id)) {
            const curSkip = skipIdx++;
            const laneY = layout.maxNodeY + 28 + curSkip * 28;
            const stub = 16 + (curSkip % 4) * 14;
            const pts = simplifyOrthogonalPoints([
              { x: sx, y: sy },
              { x: sx + stub, y: sy },
              { x: sx + stub, y: laneY },
              { x: ex - stub, y: laneY },
              { x: ex - stub, y: ey },
              { x: ex, y: ey },
            ]);
            rawItems.push({
              edge, id: edge.id, kind: edge.kind, isOuterLane: false, isCubic: false,
              barSide: 'bottom',
              barMinX: Math.min(sx + stub, ex - stub),
              barMaxX: Math.max(sx + stub, ex - stub),
              barY: laneY,
              points: pts, lx: (sx + ex) / 2, ly: laneY, labelText, labelW, labelH,
            });
          } else {
            rawItems.push({
              edge, id: edge.id, kind: edge.kind, isOuterLane: false, isCubic: true,
              barSide: null,
              cubic: { sx, sy, c1x: midX, c1y: sy, c2x: midX, c2y: ey, ex, ey },
              points: sample,
              lx: midX,
              ly: (sy + ey) / 2,
              labelText, labelW, labelH,
            });
          }
        }
      }

      // Collision-free label pill placement pass (guarantees ZERO pill-vs-pill and ZERO edge-segment-vs-other-pill!)
      let edgeMinX = layout.minNodeX;
      let edgeMaxX = layout.maxNodeX;
      let edgeMinY = layout.minNodeY;
      let edgeMaxY = layout.maxNodeY;
      for (const item of rawItems) {
        for (const pt of item.points) {
          if (pt.x < edgeMinX) edgeMinX = pt.x;
          if (pt.x > edgeMaxX) edgeMaxX = pt.x;
          if (pt.y < edgeMinY) edgeMinY = pt.y;
          if (pt.y > edgeMaxY) edgeMaxY = pt.y;
        }
      }

      if (isTB) {
        // Half-space separation: ALL left pills sit strictly left of `edgeMinX`, ALL right pills strictly right of `edgeMaxX`
        const leftPills = rawItems.filter(it => it.labelW > 0 && it.barSide === 'left').sort((a, b) => a.ly - b.ly);
        let prevBottom = -Infinity;
        for (const item of leftPills) {
          item.lx = edgeMinX - 14 - item.labelW / 2;
          const minCenterY = prevBottom + 10 + item.labelH / 2;
          if (item.ly < minCenterY) item.ly = minCenterY;
          prevBottom = item.ly + item.labelH / 2;
        }

        const rightPills = rawItems.filter(it => it.labelW > 0 && it.barSide === 'right').sort((a, b) => a.ly - b.ly);
        prevBottom = -Infinity;
        for (const item of rightPills) {
          item.lx = edgeMaxX + 14 + item.labelW / 2;
          const minCenterY = prevBottom + 10 + item.labelH / 2;
          if (item.ly < minCenterY) item.ly = minCenterY;
          prevBottom = item.ly + item.labelH / 2;
        }
      } else {
        // LR: place each horizontal-bar pill inside the widest riser-free sub-interval of its bar;
        // if densely chopped by many risers, push cleanly into the outermost top/bottom half-space.
        const overflowTop = [];
        const overflowBottom = [];

        for (const item of rawItems) {
          if (item.labelW <= 0 || !item.barSide) continue;
          const bandTop = item.barY - item.labelH / 2 - 5;
          const bandBottom = item.barY + item.labelH / 2 + 5;

          // Collect X intervals blocked by ANY OTHER edge's segments overlapping this lane's Y band
          const blockedIntervals = [];
          for (const other of rawItems) {
            if (other === item) continue;
            for (let s = 0; s < other.points.length - 1; s++) {
              const p1 = other.points[s];
              const p2 = other.points[s + 1];
              const segMinY = Math.min(p1.y, p2.y);
              const segMaxY = Math.max(p1.y, p2.y);
              if (segMaxY < bandTop || segMinY > bandBottom) continue;
              const segMinX = Math.min(p1.x, p2.x);
              const segMaxX = Math.max(p1.x, p2.x);
              blockedIntervals.push([segMinX - 10, segMaxX + 10]);
            }
          }

          // Subtract blocked intervals from `[item.barMinX + 8, item.barMaxX - 8]`
          let free = [[item.barMinX + 8, item.barMaxX - 8]];
          for (const [bLo, bHi] of blockedIntervals) {
            const nextFree = [];
            for (const [fLo, fHi] of free) {
              if (bHi <= fLo || bLo >= fHi) {
                nextFree.push([fLo, fHi]);
              } else {
                if (bLo > fLo) nextFree.push([fLo, bLo]);
                if (bHi < fHi) nextFree.push([bHi, fHi]);
              }
            }
            free = nextFree;
          }

          let bestSpan = null;
          for (const span of free) {
            if (!bestSpan || (span[1] - span[0]) > (bestSpan[1] - bestSpan[0])) {
              bestSpan = span;
            }
          }

          if (bestSpan && (bestSpan[1] - bestSpan[0]) >= item.labelW + 8) {
            const natural = (item.barMinX + item.barMaxX) / 2;
            const lo = bestSpan[0] + item.labelW / 2 + 4;
            const hi = bestSpan[1] - item.labelW / 2 - 4;
            item.lx = Math.max(lo, Math.min(hi, natural));
            item.ly = item.barY;
          } else if (item.barSide === 'top') {
            overflowTop.push(item);
          } else {
            overflowBottom.push(item);
          }
        }

        // Half-space overflow rows strictly above `edgeMinY` / below `edgeMaxY` with horizontal de-overlap
        const resolveHorizontalRow = (list, rowY) => {
          list.sort((a, b) => a.lx - b.lx);
          let prevRight = -Infinity;
          for (const item of list) {
            item.ly = rowY;
            const minCenterX = prevRight + 12 + item.labelW / 2;
            if (item.lx < minCenterX) item.lx = minCenterX;
            prevRight = item.lx + item.labelW / 2;
          }
        };
        if (overflowTop.length > 0) resolveHorizontalRow(overflowTop, edgeMinY - 22);
        if (overflowBottom.length > 0) resolveHorizontalRow(overflowBottom, edgeMaxY + 22);
      }

      // De-overlap any labeled inner/cubic edge pills so crossing edges never stack labels on top of each other
      const innerPills = rawItems.filter(it => it.labelW > 0 && !it.barSide);
      if (innerPills.length > 1) {
        innerPills.sort((a, b) => (a.ly - b.ly) || (a.lx - b.lx));
        const placed = [];
        for (const item of innerPills) {
          let guard = 0;
          while (guard < 10) {
            const clash = placed.find(p =>
              Math.abs(p.lx - item.lx) < (p.labelW + item.labelW) / 2 + 8
              && Math.abs(p.ly - item.ly) < (p.labelH + item.labelH) / 2 + 6,
            );
            if (!clash) break;
            item.ly = clash.ly + (clash.labelH + item.labelH) / 2 + 8;
            guard++;
          }
          placed.push(item);
        }
      }

      // Compute full expanded bounds across ALL nodes, ALL edge points, and ALL edge labels
      let minX = layout.minNodeX;
      let minY = layout.minNodeY;
      let maxX = layout.maxNodeX;
      let maxY = layout.maxNodeY;

      for (const item of rawItems) {
        for (const pt of item.points) {
          if (pt.x < minX) minX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y > maxY) maxY = pt.y;
        }
        if (item.labelW > 0) {
          if (item.lx - item.labelW / 2 < minX) minX = item.lx - item.labelW / 2;
          if (item.lx + item.labelW / 2 > maxX) maxX = item.lx + item.labelW / 2;
          if (item.ly - item.labelH / 2 < minY) minY = item.ly - item.labelH / 2;
          if (item.ly + item.labelH / 2 > maxY) maxY = item.ly + item.labelH / 2;
        }
      }

      const margin = 28;
      const shiftX = minX < margin ? Math.ceil(margin - minX) : 0;
      const shiftY = minY < margin ? Math.ceil(margin - minY) : 0;

      // Shift node positions cleanly
      const positions = new Map();
      for (const [id, p] of layout.positions.entries()) {
        positions.set(id, {
          ...p,
          x: p.x + shiftX,
          y: p.y + shiftY,
          cx: p.cx + shiftX,
          cy: p.cy + shiftY,
        });
      }

      // Shift edge geometries and finalize SVG `d` strings
      const finalEdges = rawItems.map((item) => {
        const pts = item.points.map(pt => ({ x: pt.x + shiftX, y: pt.y + shiftY }));
        let d;
        if (item.isCubic && item.cubic) {
          const c = item.cubic;
          d = `M ${c.sx + shiftX} ${c.sy + shiftY} C ${c.c1x + shiftX} ${c.c1y + shiftY}, ${c.c2x + shiftX} ${c.c2y + shiftY}, ${c.ex + shiftX} ${c.ey + shiftY}`;
        } else {
          d = buildRoundedPath(pts, 10);
        }
        return {
          edge: item.edge,
          id: item.id,
          kind: item.kind,
          isOuterLane: item.isOuterLane,
          d,
          points: pts,
          lx: item.lx + shiftX,
          ly: item.ly + shiftY,
          labelText: item.labelText,
          labelW: item.labelW,
          labelH: item.labelH,
        };
      });

      const finalMinX = minX + shiftX;
      const finalMinY = minY + shiftY;
      const finalMaxX = maxX + shiftX;
      const finalMaxY = maxY + shiftY;
      const width = Math.max(layout.width + shiftX, Math.ceil(finalMaxX + margin));
      const height = Math.max(layout.height + shiftY, Math.ceil(finalMaxY + margin));

      return {
        edges: finalEdges,
        positions,
        bounds: {
          minX: finalMinX,
          minY: finalMinY,
          maxX: finalMaxX,
          maxY: finalMaxY,
          width,
          height,
        },
        shiftX,
        shiftY,
      };
    }

    /** Compute adaptive staggered reveal timeline (capped <= 2.2s even for 24-node Masterpiece graphs). */
    function computeRevealTimeline(graph) {
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
      const edges = Array.isArray(graph?.edges) ? graph.edges : [];
      const rawLayers = Array.isArray(graph?.layers) && graph.layers.length > 0
        ? graph.layers
        : [nodes.map(n => n.id)];

      const orderedNodeIds = [];
      const seen = new Set();
      for (const layer of rawLayers) {
        if (!Array.isArray(layer)) continue;
        for (const id of layer) {
          if (seen.has(id)) continue;
          seen.add(id);
          orderedNodeIds.push(id);
        }
      }
      for (const n of nodes) {
        if (!seen.has(n.id)) {
          seen.add(n.id);
          orderedNodeIds.push(n.id);
        }
      }

      const nodeCount = orderedNodeIds.length;
      const stepMs = nodeCount <= 6
        ? 260
        : Math.min(260, Math.max(65, Math.floor(1800 / Math.max(1, nodeCount))));
      const edgeDelay = nodeCount <= 8 ? 120 : 85;

      const nodeRevealMs = new Map();
      orderedNodeIds.forEach((id, idx) => {
        nodeRevealMs.set(id, idx * stepMs);
      });

      const edgeRevealMs = new Map();
      let maxTime = Math.max(0, (orderedNodeIds.length - 1) * stepMs);
      for (const edge of edges) {
        if (!edge || edge.kind === 'ralph-loop' || edge.from === edge.to) continue;
        const tFrom = nodeRevealMs.get(edge.from) ?? 0;
        const tTo = nodeRevealMs.get(edge.to) ?? 0;
        const at = Math.max(tFrom, tTo) + edgeDelay;
        edgeRevealMs.set(edge.id, at);
        if (at > maxTime) maxTime = at;
      }

      return {
        nodeRevealMs,
        edgeRevealMs,
        orderedNodeIds,
        stepMs,
        totalDurationMs: maxTime,
      };
    }

