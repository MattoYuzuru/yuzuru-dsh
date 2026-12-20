/**
 * Cordis 4.2 safe optional-service helpers, WeakMap root hot-reload parking,
 * and synchronous disposal fences for `@local/dsh-proactive-bots`.
 */

import { DisposedError } from './errors.js';

const ROOT_PARKING = new WeakMap();

/**
 * Safely read a service from a Cordis 4.2 Context (`ctx.get(name)`) or a mock object.
 * Never falls back to bare `ctx[name]` on a Cordis context (which throws without `inject`).
 */
export function getOptionalService(ctx, name) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') return ctx.get(name);
  return ctx[name];
}

/**
 * Bind an optional Cordis service reactively across immediate startup, delayed
 * activation, and hot-reload restarts, pushing a synchronous disposer into `disposers`.
 */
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
      // Optional service unavailable.
    }
  }
}

/**
 * WeakMap-backed root hot-reload parking slot keyed on `ctx.root ?? ctx`.
 * Preserves ephemeral kill-switch flags, in-flight leases, or caches cleanly across
 * Cordis hot reloads without leaking memory once the root context is GC'd.
 */
export function getRootParkingStore(ctx, namespace = 'proactive-bots') {
  const root = ctx?.root ?? ctx;
  if (!root || (typeof root !== 'object' && typeof root !== 'function')) {
    return new Map();
  }
  let rootMap = ROOT_PARKING.get(root);
  if (!rootMap) {
    rootMap = new Map();
    ROOT_PARKING.set(root, rootMap);
  }
  let nsMap = rootMap.get(namespace);
  if (!nsMap) {
    nsMap = new Map();
    rootMap.set(namespace, nsMap);
  }
  return nsMap;
}

/**
 * Create a disposal fence so async callbacks or delayed timers never touch a retired fiber.
 */
export function createDisposalFence(label = 'proactive-bots') {
  let disposed = false;
  let generation = 0;

  return {
    get disposed() {
      return disposed;
    },
    get generation() {
      return generation;
    },
    assertAlive(operation = label) {
      if (disposed) {
        throw new DisposedError(`${operation} rejected: runtime disposed`);
      }
    },
    guard(fn, operation = label) {
      return (...args) => {
        if (disposed) {
          throw new DisposedError(`${operation} rejected: runtime disposed`);
        }
        return fn(...args);
      };
    },
    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
