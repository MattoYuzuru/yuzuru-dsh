/**
 * Shared Cordis 4.2 optional-service helpers for `@local/dsh-agent-factory`.
 * Keeps `agent-factory` 100% standalone-runnable when sibling plugins are absent.
 */

export function getOptionalService(ctx, key) {
  if (!ctx || !key) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
}

export function bindOptionalService(ctx, serviceKey, disposers, attach) {
  if (typeof ctx?.inject === 'function') {
    try {
      const fork = ctx.inject([serviceKey], (childCtx) => {
        const off = attach(childCtx);
        if (typeof off === 'function' && typeof childCtx.effect === 'function') {
          childCtx.effect(() => off);
        }
      });
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose());
        return;
      }
    } catch {
      // fall through to direct binding in minimal test contexts
    }
  }
  if (getOptionalService(ctx, serviceKey)) {
    const off = attach(ctx);
    if (typeof off === 'function') disposers.push(off);
  }
}
