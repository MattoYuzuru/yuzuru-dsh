import { createFeature as remote } from './remote.js';
import { createFeature as dive } from './dive.js';
import { createFeature as autonomy } from './autonomy.js';
import { createFeature as surfaces } from './surfaces.js';
import { createFeature as performance } from './performance.js';
import { createFeature as trust } from './trust.js';
import { DisposedError, ConflictError, ValidationError } from '../shared/errors.js';

// All feature entry points live behind the native Connection owner boundary.
// Factories are code imports or test overrides. Never evaluate config/module names.
const builtins = Object.freeze({ remote, dive, autonomy, surfaces, trust, performance });
const keys = Object.freeze(['trust', 'surfaces', 'autonomy', 'dive', 'remote', 'performance']);

export function featureRegistry(services, overrides = {}) {
  const active = new Map(), pending = new Set();
  const controller = new AbortController();
  let generation = new AbortController();
  const lifecycle = { ready: false, resetting: false };
  services.features = Object.create(null);
  services.lifecycleSignal = controller.signal;
  const stopped = () => controller.signal.aborted;

  async function invoke(key, payload) {
    if (stopped()) throw new DisposedError();
    if (!lifecycle.ready || lifecycle.resetting) throw new ConflictError('Dots is restarting');
    const feature = active.get(key);
    if (!feature?.handle) throw new ValidationError('Unavailable feature');
    const epoch = services.resetEpoch;
    const signal = AbortSignal.any([controller.signal, generation.signal, ...(payload.signal ? [payload.signal] : [])]);
    signal.throwIfAborted();
    const op = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return feature.handle({ ...payload, signal });
    });
    pending.add(op);
    try {
      const result = await op;
      signal.throwIfAborted();
      if (stopped() || epoch !== services.resetEpoch) throw new DisposedError();
      return result;
    } finally { pending.delete(op); }
  }

  return {
    keys: () => [...active.keys()].filter(key => typeof active.get(key).handle === 'function'),
    invoke,
    async prepare() {
      for (const key of keys) {
        const factory = overrides.featureFactories?.[key] ?? builtins[key];
        if (!factory) continue;
        const feature = await factory(services, overrides);
        if (!feature || typeof feature !== 'object') throw new TypeError('Invalid feature ' + key);
        services.features[key] = feature;
        active.set(key, feature);
      }
    },
    async start() {
      for (const feature of active.values()) await feature.start?.();
      lifecycle.ready = true;
    },
    async reset() {
      if (stopped()) throw new DisposedError();
      if (lifecycle.resetting) throw new ConflictError('Dots reset in progress');
      lifecycle.resetting = true;
      try {
        generation.abort();
        await Promise.allSettled([...pending]);
        for (const feature of [...active.values()].reverse()) await feature.reset?.();
      } finally {
        generation = new AbortController();
        lifecycle.resetting = false;
      }
    },
    async dispose() {
      if (stopped()) return;
      controller.abort();
      lifecycle.ready = false;
      const errors = [];
      for (const feature of [...active.values()].reverse()) {
        try { await feature.dispose?.(); } catch (e) { errors.push(e); }
      }
      await Promise.allSettled([...pending]);
      active.clear();
      if (errors.length) throw new AggregateError(errors, 'Failed to stop Dots features');
    },
  };
}
