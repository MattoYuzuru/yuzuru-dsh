/**
 * Lightweight in-process event bus driving live Remote updates across UI surfaces.
 */

export class TeamworkEventBus {
  constructor() {
    this.listeners = new Set()
    this.sequence = 0
  }

  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('TeamworkEventBus listener must be a function')
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(type, payload) {
    const event = {
      id: ++this.sequence,
      type,
      timestamp: new Date().toISOString(),
      payload,
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors.
      }
    }
    return event
  }

  get subscriberCount() {
    return this.listeners.size
  }

  clear() {
    this.listeners.clear()
  }
}
