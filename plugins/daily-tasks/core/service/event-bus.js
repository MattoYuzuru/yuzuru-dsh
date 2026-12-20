/**
 * Lightweight in-process event bus driving live Remote updates across UI surfaces.
 */

export class ChecklistEventBus {
  constructor() {
    this.listeners = new Set()
    this.sequence = 0
  }

  /**
   * Subscribe to checklist domain events.
   * @param {(event: { id: number, type: string, timestamp: string, payload: unknown }) => void} listener
   * @returns {() => void} unsubscribe disposer
   */
  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('ChecklistEventBus listener must be a function')
    }
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Emit one event to all current listeners, isolating listener errors.
   * @param {string} type
   * @param {unknown} payload
   */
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
        // One broken subscriber must never block other listeners or domain commits.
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
