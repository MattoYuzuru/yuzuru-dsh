/**
 * Backpressure-safe DSH Gateway `localProactiveBots/follow` stream adapter.
 * Attaches before baseline snapshot; ends stream cleanly on queue overrun so
 * Gateway re-subscribes and the client reloads authoritative state.
 */

function toJsonRecord(payload) {
  try {
    const clean = JSON.parse(JSON.stringify(payload ?? {}));
    return clean && typeof clean === 'object' && !Array.isArray(clean) ? clean : { value: clean };
  } catch {
    return {};
  }
}

function sanitizeOverlayPosition(pos) {
  if (!pos || typeof pos !== 'object') return undefined;
  const out = {};
  if (Number.isFinite(Number(pos.x))) out.x = Number(pos.x);
  if (Number.isFinite(Number(pos.y))) out.y = Number(pos.y);
  if (typeof pos.quadrant === 'string') out.quadrant = pos.quadrant.slice(0, 32);
  if (typeof pos.displayId === 'string') out.displayId = pos.displayId.slice(0, 64);
  return out;
}

function sanitizeOverlayPrimitive(prim) {
  if (!prim || typeof prim !== 'object') return null;
  const out = {};
  if (typeof prim.id === 'string') out.id = prim.id.slice(0, 128);
  if (typeof prim.type === 'string') out.type = prim.type.slice(0, 32);
  if (typeof prim.layerDepth === 'string') out.layerDepth = prim.layerDepth.slice(0, 32);
  if (typeof prim.interactive === 'boolean') out.interactive = prim.interactive;
  if (prim.style && typeof prim.style === 'object') {
    const style = {};
    if (typeof prim.style.color === 'string') style.color = prim.style.color.slice(0, 32);
    if (Number.isFinite(Number(prim.style.strokeWidth))) style.strokeWidth = Number(prim.style.strokeWidth);
    if (Number.isFinite(Number(prim.style.opacity))) style.opacity = Number(prim.style.opacity);
    if (typeof prim.style.variant === 'string') style.variant = prim.style.variant.slice(0, 24);
    out.style = style;
  }
  if (Array.isArray(prim.points)) {
    out.points = prim.points
      .filter(pt => pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y)))
      .slice(0, 512)
      .map(pt => ({ x: Number(pt.x), y: Number(pt.y) }));
  }
  if (prim.anchor && typeof prim.anchor === 'object') {
    const anchor = {};
    if (typeof prim.anchor.mode === 'string') anchor.mode = prim.anchor.mode.slice(0, 16);
    if (Number.isFinite(Number(prim.anchor.x))) anchor.x = Number(prim.anchor.x);
    if (Number.isFinite(Number(prim.anchor.y))) anchor.y = Number(prim.anchor.y);
    if (Number.isFinite(Number(prim.anchor.w))) anchor.w = Number(prim.anchor.w);
    if (Number.isFinite(Number(prim.anchor.h))) anchor.h = Number(prim.anchor.h);
    if (typeof prim.anchor.axId === 'string') anchor.axId = prim.anchor.axId.slice(0, 128);
    out.anchor = anchor;
  }
  return out;
}

export function sanitizeFollowFramePayload(type, payload) {
  const clean = toJsonRecord(payload);
  const norm = String(type ?? '').replaceAll('/', '.');

  if (norm === 'dive.state') {
    const out = {};
    if (clean.botId !== undefined) out.botId = clean.botId ?? null;
    if (clean.sessionId !== undefined) out.sessionId = clean.sessionId ?? null;
    if (clean.id !== undefined) out.id = clean.id ?? null;
    if (typeof clean.phase === 'string') out.phase = clean.phase;
    if (typeof clean.source === 'string') out.source = clean.source;
    if (typeof clean.mode === 'string') out.mode = clean.mode;
    if (Number.isFinite(Number(clean.count))) out.count = Number(clean.count);
    if (typeof clean.reason === 'string') out.reason = clean.reason;
    if (typeof clean.supported === 'boolean') out.supported = clean.supported;
    return out;
  }

  if (norm === 'dive.overlay') {
    const out = {};
    if (clean.botId !== undefined) out.botId = clean.botId ?? null;
    if (typeof clean.capsuleMode === 'string') out.capsuleMode = clean.capsuleMode;
    const pos = sanitizeOverlayPosition(clean.position);
    if (pos) out.position = pos;
    if (typeof clean.expandedActions === 'boolean') out.expandedActions = clean.expandedActions;
    if (typeof clean.clickThrough === 'boolean') out.clickThrough = clean.clickThrough;
    if (typeof clean.activeLayer === 'string') out.activeLayer = clean.activeLayer;
    if (typeof clean.paletteColor === 'string') out.paletteColor = clean.paletteColor;
    if (Number.isFinite(Number(clean.strokeCount))) out.strokeCount = Number(clean.strokeCount);
    if (Array.isArray(clean.primitives)) {
      out.primitives = clean.primitives.map(sanitizeOverlayPrimitive).filter(Boolean);
    }
    return out;
  }

  if (norm === 'dive.autonomous') {
    const out = {};
    if (clean.botId !== undefined) out.botId = clean.botId ?? null;
    if (clean.runId !== undefined) out.runId = clean.runId ?? null;
    if (clean.id !== undefined) out.id = clean.id ?? null;
    if (typeof clean.mode === 'string') out.mode = clean.mode;
    if (typeof clean.status === 'string') out.status = clean.status;
    if (Number.isFinite(Number(clean.currentStep))) out.currentStep = Number(clean.currentStep);
    if (Number.isFinite(Number(clean.totalSteps))) out.totalSteps = Number(clean.totalSteps);
    if (clean.awaitingApprovalId !== undefined) out.awaitingApprovalId = clean.awaitingApprovalId ?? null;
    if (clean.stepId !== undefined) out.stepId = clean.stepId ?? null;
    if (typeof clean.targetApp === 'string') out.targetApp = clean.targetApp.slice(0, 64);
    if (typeof clean.reason === 'string') out.reason = clean.reason.slice(0, 64);
    return out;
  }

  return clean;
}

export async function* frames(bus, baseline, signal, limit = 128) {
  signal.throwIfAborted();
  const queue = [];
  let resume;
  let full = false;
  const wake = () => {
    resume?.();
    resume = undefined;
  };
  const off = bus.subscribe(({ id, type, payload }) => {
    if (full || signal.aborted) return;
    if (queue.length >= limit) {
      full = true;
      queue.length = 0;
    } else {
      queue.push({ id, type, payload: sanitizeFollowFramePayload(type, payload) });
    }
    wake();
  });
  signal.addEventListener('abort', wake, { once: true });
  try {
    yield { id: 0, type: 'baseline', payload: toJsonRecord(await baseline()) };
    while (!full && !signal.aborted) {
      if (queue.length) {
        yield queue.shift();
      } else {
        await new Promise((resolve) => {
          resume = resolve;
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', wake);
    off();
  }
}

export function install(ctx, eventBus, name, baseline, TypertRemoteService) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort(), `${name}: stream lifetime`);
  class ProactiveChanges extends TypertRemoteService {
    constructor() {
      super(ctx, name);
    }
    follow(signal) {
      if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') {
        throw new Error('Owner access required');
      }
      return frames(eventBus, baseline, AbortSignal.any([signal, lifetime.signal]));
    }
  }
  return new ProactiveChanges();
}
