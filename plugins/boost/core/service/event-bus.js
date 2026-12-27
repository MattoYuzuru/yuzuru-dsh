/**
 * Bounded event bus with error isolation for live Boost run streaming.
 */

export class BoostEventBus {
  constructor() {
    this.listeners = new Set();
    this.seq = 0;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(type, payload = {}) {
    const event = {
      id: ++this.seq,
      type: String(type || 'update'),
      payload,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return event;
  }

  clear() {
    this.listeners.clear();
  }
}
