import { randomUUID } from 'node:crypto';
import { ValidationError } from '../shared/errors.js';

export const LAYER_DEPTHS = Object.freeze(['spotlight_backdrop', 'below_hud', 'above_content', 'hud_top']);
export const PRIMITIVE_TYPES = Object.freeze([
  'pen', 'highlighter', 'arrow', 'circle', 'box', 'callout',
  'spotlight', 'cursor', 'click_ripple', 'som_badges', 'eraser',
]);
export const STYLE_VARIANTS = Object.freeze(['solid', 'dashed', 'hand_drawn']);
export const CAPSULE_MODES = Object.freeze(['normal', 'compact']);
export const QUADRANTS = Object.freeze(['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right', 'custom']);

const COLOR_RE = /^(?:#[0-9a-f]{6}(?:[0-9a-f]{2})?|sapphire|sky|mint|amber|coral|pink|violet|white|black)$/i;
const MAX_PRIMITIVES = 200;
const MAX_HISTORY = 40;

export class FrameTransform {
  constructor(viewport = {}) {
    const displays = Array.isArray(viewport.displays) && viewport.displays.length
      ? viewport.displays.map(d => ({
          id: String(d.id ?? 'primary'),
          originX: Number(d.originX ?? 0),
          originY: Number(d.originY ?? 0),
          width: Math.max(1, Number(d.width ?? 1920)),
          height: Math.max(1, Number(d.height ?? 1080)),
          scaleFactor: Math.max(0.5, Number(d.scaleFactor ?? 1)),
        }))
      : [{
          id: String(viewport.displayId ?? 'primary'),
          originX: Number(viewport.originX ?? 0),
          originY: Number(viewport.originY ?? 0),
          width: Math.max(1, Number(viewport.width ?? 1920)),
          height: Math.max(1, Number(viewport.height ?? 1080)),
          scaleFactor: Math.max(0.5, Number(viewport.scaleFactor ?? 1)),
        }];
    this.displays = displays;
  }

  getDisplay(displayId = null) {
    if (displayId != null) {
      const found = this.displays.find(d => d.id === String(displayId));
      if (found) return found;
    }
    return this.displays[0];
  }

  findDisplayForPoint(x, y) {
    return this.displays.find(d =>
      x >= d.originX && x < d.originX + d.width &&
      y >= d.originY && y < d.originY + d.height,
    ) ?? this.displays[0];
  }

  findDisplayForPixelPoint(px, py) {
    return this.displays.find(d => {
      const minX = d.originX * d.scaleFactor;
      const maxX = (d.originX + d.width) * d.scaleFactor;
      const minY = d.originY * d.scaleFactor;
      const maxY = (d.originY + d.height) * d.scaleFactor;
      return px >= minX && px < maxX && py >= minY && py < maxY;
    }) ?? this.displays[0];
  }

  toScreenCoords({ x = 0, y = 0, w = 0, h = 0, normalized = true, displayId = null } = {}) {
    const nx = Number(x);
    const ny = Number(y);
    const nw = Number(w);
    const nh = Number(h);
    if (![nx, ny, nw, nh].every(Number.isFinite)) {
      throw new ValidationError('dive_input');
    }
    const d = displayId != null
      ? this.getDisplay(displayId)
      : (normalized ? this.displays[0] : this.findDisplayForPoint(nx, ny));
    const screenX = normalized ? d.originX + nx * d.width : nx;
    const screenY = normalized ? d.originY + ny * d.height : ny;
    const screenW = normalized ? nw * d.width : nw;
    const screenH = normalized ? nh * d.height : nh;
    return {
      displayId: d.id,
      scaleFactor: d.scaleFactor,
      x: Math.round(screenX * 100) / 100,
      y: Math.round(screenY * 100) / 100,
      w: Math.max(0, Math.round(screenW * 100) / 100),
      h: Math.max(0, Math.round(screenH * 100) / 100),
      pixelX: Math.round(screenX * d.scaleFactor),
      pixelY: Math.round(screenY * d.scaleFactor),
      pixelW: Math.max(0, Math.round(screenW * d.scaleFactor)),
      pixelH: Math.max(0, Math.round(screenH * d.scaleFactor)),
    };
  }

  toNormalizedCoords({ x = 0, y = 0, w = 0, h = 0, displayId = null, fromPixels = false } = {}) {
    const rawX = Number(x);
    const rawY = Number(y);
    const rawW = Number(w);
    const rawH = Number(h);
    if (![rawX, rawY, rawW, rawH].every(Number.isFinite)) {
      throw new ValidationError('dive_input');
    }
    const d = displayId != null
      ? this.getDisplay(displayId)
      : (fromPixels
          ? this.findDisplayForPixelPoint(rawX, rawY)
          : this.findDisplayForPoint(rawX, rawY));
    const scale = fromPixels ? d.scaleFactor : 1;
    const lx = rawX / scale;
    const ly = rawY / scale;
    const lw = rawW / scale;
    const lh = rawH / scale;
    const clamp01 = v => Math.max(0, Math.min(1, Math.round(v * 10000) / 10000));
    return {
      displayId: d.id,
      x: clamp01((lx - d.originX) / d.width),
      y: clamp01((ly - d.originY) / d.height),
      w: clamp01(lw / d.width),
      h: clamp01(lh / d.height),
    };
  }

  clampToViewport({ x = 0, y = 0, w = 0, h = 0, displayId = null, margin = 0 } = {}) {
    const d = this.getDisplay(displayId);
    const m = Math.max(0, Number(margin) || 0);
    const cw = Math.max(0, Math.min(d.width - 2 * m, Number(w) || 0));
    const ch = Math.max(0, Math.min(d.height - 2 * m, Number(h) || 0));
    const minX = d.originX + m;
    const maxX = Math.max(minX, d.originX + d.width - cw - m);
    const minY = d.originY + m;
    const maxY = Math.max(minY, d.originY + d.height - ch - m);
    return {
      displayId: d.id,
      x: Math.max(minX, Math.min(maxX, Number(x) || 0)),
      y: Math.max(minY, Math.min(maxY, Number(y) || 0)),
      w: cw,
      h: ch,
    };
  }
}

export function sanitizeStyle(raw = {}, defaults = {}) {
  const color = typeof raw.color === 'string' && COLOR_RE.test(raw.color.trim())
    ? raw.color.trim()
    : (defaults.color ?? '#38BDF8');
  const strokeWidth = Number.isFinite(Number(raw.strokeWidth))
    ? Math.max(1, Math.min(36, Number(raw.strokeWidth)))
    : (defaults.strokeWidth ?? 3);
  const opacity = Number.isFinite(Number(raw.opacity))
    ? Math.max(0.05, Math.min(1, Number(raw.opacity)))
    : (defaults.opacity ?? 1);
  const variant = STYLE_VARIANTS.includes(raw.variant)
    ? raw.variant
    : (defaults.variant ?? 'solid');
  return { color, strokeWidth, opacity, variant };
}

export function sanitizeAnchor(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const mode = ['screen', 'window', 'ax_id'].includes(raw.mode) ? raw.mode : 'screen';
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ValidationError('dive_input');
  const out = { mode, x, y };
  if (raw.w !== undefined) {
    const w = Number(raw.w);
    if (!Number.isFinite(w) || w < 0) throw new ValidationError('dive_input');
    out.w = w;
  }
  if (raw.h !== undefined) {
    const h = Number(raw.h);
    if (!Number.isFinite(h) || h < 0) throw new ValidationError('dive_input');
    out.h = h;
  }
  if (typeof raw.axId === 'string' && raw.axId.trim()) {
    out.axId = raw.axId.trim().slice(0, 128);
  }
  return out;
}

export function sanitizePrimitive(raw, { layerDepth, style, redactor = null } = {}) {
  if (!raw || typeof raw !== 'object' || !PRIMITIVE_TYPES.includes(raw.type)) {
    throw new ValidationError('dive_input');
  }
  const id = typeof raw.id === 'string' && /^[\w.:-]{1,128}$/.test(raw.id)
    ? raw.id
    : randomUUID();
  const depth = LAYER_DEPTHS.includes(raw.layerDepth ?? layerDepth)
    ? (raw.layerDepth ?? layerDepth)
    : 'above_content';
  const primStyle = sanitizeStyle(raw.style ?? style);
  const points = Array.isArray(raw.points)
    ? raw.points.slice(0, 512).map(p => {
        const x = Number(p?.x);
        const y = Number(p?.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ValidationError('dive_input');
        return { x, y };
      })
    : undefined;
  const anchor = raw.anchor ? sanitizeAnchor(raw.anchor) : undefined;
  let text;
  if (raw.text !== undefined) {
    const str = String(raw.text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 180);
    text = redactor?.scrubString ? redactor.scrubString(str) : str;
  }
  const ttlMs = raw.ttlMs !== undefined
    ? Math.max(100, Math.min(300_000, Number(raw.ttlMs) || 0))
    : undefined;
  const interactive = raw.interactive === true;
  return {
    id,
    type: raw.type,
    layerDepth: depth,
    style: primStyle,
    interactive,
    ...(points ? { points } : {}),
    ...(anchor ? { anchor } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(ttlMs ? { ttlMs } : {}),
  };
}

export function createOverlayState({ now = Date.now, redactor = null } = {}) {
  let state = {
    capsuleMode: 'normal',
    position: { x: 24, y: 24, quadrant: 'top-center', displayId: 'primary' },
    expandedActions: false,
    clickThrough: true,
    activeLayer: 'above_content',
    paletteColor: '#38BDF8',
    primitives: [],
  };
  const undoStack = [];
  const redoStack = [];

  function prune() {
    const current = now();
    state.primitives = state.primitives.filter(p => !p.expiresAt || p.expiresAt > current);
  }

  function pushUndo() {
    undoStack.push(structuredClone(state.primitives));
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
  }

  function configure(patch = {}) {
    if (patch.capsuleMode !== undefined) {
      if (!CAPSULE_MODES.includes(patch.capsuleMode)) throw new ValidationError('dive_input');
      state.capsuleMode = patch.capsuleMode;
    }
    if (patch.expandedActions !== undefined) {
      if (typeof patch.expandedActions !== 'boolean') throw new ValidationError('dive_input');
      state.expandedActions = patch.expandedActions;
    }
    if (patch.clickThrough !== undefined) {
      if (typeof patch.clickThrough !== 'boolean') throw new ValidationError('dive_input');
      state.clickThrough = patch.clickThrough;
    }
    if (patch.activeLayer !== undefined) {
      if (!LAYER_DEPTHS.includes(patch.activeLayer)) throw new ValidationError('dive_input');
      state.activeLayer = patch.activeLayer;
    }
    if (patch.paletteColor !== undefined) {
      if (typeof patch.paletteColor !== 'string' || !COLOR_RE.test(patch.paletteColor.trim())) {
        throw new ValidationError('dive_input');
      }
      state.paletteColor = patch.paletteColor.trim();
    }
    if (patch.position !== undefined) {
      const p = patch.position;
      if (!p || typeof p !== 'object') throw new ValidationError('dive_input');
      const nextPos = { ...state.position };
      if (p.x !== undefined) {
        if (!Number.isFinite(Number(p.x))) throw new ValidationError('dive_input');
        nextPos.x = Number(p.x);
      }
      if (p.y !== undefined) {
        if (!Number.isFinite(Number(p.y))) throw new ValidationError('dive_input');
        nextPos.y = Number(p.y);
      }
      if (p.quadrant !== undefined) {
        if (!QUADRANTS.includes(p.quadrant)) throw new ValidationError('dive_input');
        nextPos.quadrant = p.quadrant;
      }
      if (p.displayId !== undefined) {
        nextPos.displayId = String(p.displayId).slice(0, 64) || 'primary';
      }
      state.position = nextPos;
    }
    return snapshot();
  }

  function draw(body = {}) {
    prune();
    const op = body.op;
    if (!['upsert', 'erase', 'undo', 'redo', 'clear'].includes(op)) {
      throw new ValidationError('dive_input');
    }
    if (op === 'undo') {
      if (undoStack.length) {
        redoStack.push(structuredClone(state.primitives));
        state.primitives = undoStack.pop();
      }
      return snapshot();
    }
    if (op === 'redo') {
      if (redoStack.length) {
        undoStack.push(structuredClone(state.primitives));
        state.primitives = redoStack.pop();
      }
      return snapshot();
    }
    if (op === 'clear') {
      if (state.primitives.length) {
        pushUndo();
        state.primitives = [];
      }
      return snapshot();
    }
    if (op === 'erase') {
      const id = body.primitive?.id ?? body.id;
      if (!id && !body.primitive?.anchor) throw new ValidationError('dive_input');
      pushUndo();
      if (id) {
        state.primitives = state.primitives.filter(p => p.id !== id);
      } else if (body.primitive?.anchor) {
        const a = sanitizeAnchor(body.primitive.anchor);
        const ax2 = a.x + (a.w ?? 0.02);
        const ay2 = a.y + (a.h ?? 0.02);
        state.primitives = state.primitives.filter(p => {
          if (p.anchor) {
            const px2 = p.anchor.x + (p.anchor.w ?? 0);
            const py2 = p.anchor.y + (p.anchor.h ?? 0);
            const overlap = !(px2 < a.x || p.anchor.x > ax2 || py2 < a.y || p.anchor.y > ay2);
            return !overlap;
          }
          if (p.points?.length) {
            return !p.points.some(pt => pt.x >= a.x && pt.x <= ax2 && pt.y >= a.y && pt.y <= ay2);
          }
          return true;
        });
      }
      return snapshot();
    }

    // op === 'upsert'
    const clean = sanitizePrimitive(body.primitive, {
      layerDepth: body.layerDepth ?? state.activeLayer,
      style: body.style ?? { color: state.paletteColor },
      redactor,
    });
    if (clean.ttlMs) clean.expiresAt = now() + clean.ttlMs;
    pushUndo();
    const idx = state.primitives.findIndex(p => p.id === clean.id);
    if (idx >= 0) state.primitives[idx] = clean;
    else {
      if (state.primitives.length >= MAX_PRIMITIVES) state.primitives.shift();
      state.primitives.push(clean);
    }
    return snapshot();
  }

  function snapshot() {
    prune();
    return {
      capsuleMode: state.capsuleMode,
      position: { ...state.position },
      expandedActions: state.expandedActions,
      clickThrough: state.clickThrough,
      activeLayer: state.activeLayer,
      paletteColor: state.paletteColor,
      strokeCount: state.primitives.length,
      primitives: state.primitives.map(({ expiresAt, ...rest }) => structuredClone(rest)),
    };
  }

  function eventFrame(botId = null) {
    return {
      ...(botId ? { botId } : {}),
      ...snapshot(),
    };
  }

  function reset() {
    state = {
      capsuleMode: 'normal',
      position: { x: 24, y: 24, quadrant: 'top-center', displayId: 'primary' },
      expandedActions: false,
      clickThrough: true,
      activeLayer: 'above_content',
      paletteColor: '#38BDF8',
      primitives: [],
    };
    undoStack.length = 0;
    redoStack.length = 0;
  }

  return { configure, draw, snapshot, eventFrame, reset };
}
