/**
 * Monotonic, cursor-synced `ProactiveEventBus` with topic subscriptions,
 * bounded history ring for mobile/UI delta sync (`sinceSeq`), and debounce support.
 */

export class ProactiveEventBus {
  constructor({ maxHistory = 500 } = {}) {
    this.maxHistory = maxHistory;
    this._seq = 0;
    this._listeners = new Set();
    this._topicListeners = new Map(); // topic -> Set<fn>
    this._history = [];
    this._debounceTimers = new Map();
  }

  get currentSeq() {
    return this._seq;
  }

  publish(type, payload = {}) {
    this._seq += 1;
    const eventType = String(type);
    // Audio is meaningful only on the current playback timeline. Retaining
    // PCM for sync also displaces durable events. Visual turns can refer to
    // the selected window and must never be replayed after reconnect.
    const isEphemeralTts = eventType === 'call.tts.chunk';
    const frame = {
      id: this._seq,
      type: eventType,
      payload: isEphemeralTts
        ? (payload && typeof payload === 'object' ? { ...payload } : { value: payload })
        : (payload && typeof payload === 'object' ? structuredClone(payload) : { value: payload }),
      timestamp: new Date().toISOString(),
    };
    const ephemeral = isEphemeralTts ||
      (frame.type.startsWith('call.') && frame.payload.visual === true);
    if (!ephemeral) {
      this._history.push(frame);
      if (this._history.length > this.maxHistory) this._history.shift();
    }

    for (const fn of [...this._listeners]) {
      try { fn(frame); } catch {}
    }
    const topicSet = this._topicListeners.get(frame.type);
    if (topicSet) {
      for (const fn of [...topicSet]) {
        try { fn(frame); } catch {}
      }
    }
    return frame;
  }

  publishDebounced(key, type, payload, debounceMs = 3000) {
    if (!debounceMs || debounceMs <= 0) {
      return Promise.resolve(this.publish(type, payload));
    }
    const prev = this._debounceTimers.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      this._debounceTimers.delete(key);
      try { prev.resolve({ superseded: true }); } catch {}
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._debounceTimers.delete(key);
        resolve(this.publish(type, payload));
      }, debounceMs);
      timer.unref?.();
      this._debounceTimers.set(key, { timer, resolve });
    });
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  subscribeTopic(topic, listener) {
    let set = this._topicListeners.get(topic);
    if (!set) {
      set = new Set();
      this._topicListeners.set(topic, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this._topicListeners.delete(topic);
    };
  }

  eventsSince(sinceSeq = 0) {
    return this._history.filter(e => e.id > sinceSeq).map(e => structuredClone(e));
  }

  /**
   * Clear replay history without disconnecting live subscribers (e.g. on onboarding reset).
   */
  clearHistory() {
    this._history = [];
  }

  clear() {
    for (const entry of this._debounceTimers.values()) {
      clearTimeout(entry.timer);
      try { entry.resolve({ superseded: true, cleared: true }); } catch {}
    }
    this._debounceTimers.clear();
    this._listeners.clear();
    this._topicListeners.clear();
  }
}
