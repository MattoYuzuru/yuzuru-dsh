export function getOptionalService(ctx, name) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    try {
      const val = ctx.get(name);
      if (val !== undefined) return val;
    } catch {}
  }
  return ctx[name];
}

export function bindOptionalService(ctx, serviceName, disposers, bindFn) {
  if (!ctx || typeof bindFn !== 'function') return;
  const existing = getOptionalService(ctx, serviceName);
  if (existing) {
    const d = bindFn(ctx, existing);
    if (typeof d === 'function') disposers.push(d);
    return;
  }
  if (typeof ctx.inject === 'function') {
    try {
      const stop = ctx.inject([serviceName], (childCtx) => {
        const svc = getOptionalService(childCtx, serviceName);
        if (!svc) return;
        const d = bindFn(childCtx, svc);
        if (typeof d === 'function' && typeof childCtx.effect === 'function') {
          childCtx.effect(() => d);
        }
      });
      if (typeof stop === 'function') disposers.push(stop);
    } catch {}
  }
}
