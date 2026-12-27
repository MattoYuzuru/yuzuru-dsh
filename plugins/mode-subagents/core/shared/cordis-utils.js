/**
 * Cordis 4.x safe optional-service helpers.
 * Never access optional services directly via `ctx[name]` when `ctx.get` is present.
 */

export function getOptionalService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') return ctx.get(name);
  return ctx[name];
}

export function bindOptionalService(ctx, serviceName, disposers, bindFn) {
  if (!ctx) return;
  const hasRealCordisInject = typeof ctx.inject === 'function' && ctx.fiber !== undefined;
  if (hasRealCordisInject) {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const off = bindFn(childCtx);
        if (typeof off === 'function') {
          childCtx.effect?.(() => off);
        }
      });
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose());
      }
    } catch {
      // Optional service unavailable in this profile.
    }
    return;
  }

  if (getOptionalService(ctx, serviceName)) {
    const off = bindFn(ctx);
    if (typeof off === 'function') disposers.push(off);
    return;
  }

  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const off = bindFn(childCtx);
        if (typeof off === 'function') {
          childCtx.effect?.(() => off);
        }
      });
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose());
      }
    } catch {
      // Optional service unavailable in this composition.
    }
  }
}

export function readVolatile(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    const val = field.get();
    return val === undefined || val === null ? fallback : val;
  }
  return field === undefined || field === null ? fallback : field;
}
