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
      queue.push({ id, type, payload: toJsonRecord(payload) });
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
