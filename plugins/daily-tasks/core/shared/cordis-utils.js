/**
 * Cordis 4.1.0 safe optional-service helpers.
 *
 * In Cordis 4.1.0, `ctx.get(name)` safely returns `undefined` when a service is
 * inactive or absent, whereas bare property access `ctx[name]` throws
 * `cannot get property <name> without inject` if `name` is not declared in
 * `inject`. Never fall back from `ctx.get(name)` to `ctx[name]` on a Cordis
 * context.
 */

/**
 * Safely read a service from either a Cordis `Context` (via `ctx.get(name)`)
 * or a plain test/standalone mock object (via `ctx[name]`).
 * @param {object | null | undefined} ctx
 * @param {string} name
 * @returns {any}
 */
export function getOptionalService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

/**
 * Bind an optional Cordis service safely across immediate activation, delayed
 * activation, and hot-reload restarts, pushing a synchronous disposer into
 * `disposers`.
 *
 * @param {object} ctx
 * @param {string} serviceName
 * @param {Array<() => unknown>} disposers
 * @param {(targetCtx: object) => (() => unknown) | void} bindFn
 */
export function bindOptionalService(ctx, serviceName, disposers, bindFn) {
  if (!ctx) return

  // Real Cordis contexts carry a `fiber` and support reactive `ctx.inject([dep], cb)`
  // which fires both when `serviceName` is already active AND when it restarts later.
  const hasRealCordisInject = typeof ctx.inject === 'function' && ctx.fiber !== undefined
  if (hasRealCordisInject) {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const off = bindFn(childCtx)
        if (typeof off === 'function') {
          childCtx.effect?.(() => off)
        }
      })
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose())
      }
    } catch {
      // Optional service not available in this profile.
    }
    return
  }

  // Standalone / unit-test mock contexts without `ctx.fiber`:
  // bind immediately if already present, otherwise wait via `ctx.inject` if mocked.
  if (getOptionalService(ctx, serviceName)) {
    const off = bindFn(ctx)
    if (typeof off === 'function') disposers.push(off)
    return
  }

  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject([serviceName], (childCtx) => {
        const off = bindFn(childCtx)
        if (typeof off === 'function') {
          childCtx.effect?.(() => off)
        }
      })
      if (typeof fork?.dispose === 'function') {
        disposers.push(() => fork.dispose())
      }
    } catch {
      // Optional service not available in this composition.
    }
  }
}
