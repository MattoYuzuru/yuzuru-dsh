/** In-memory completion feed for the authenticated DSH Gateway Remote stream. */
import { randomUUID } from 'node:crypto';

export class NotificationHub {
  #seq = 0;
  #events = [];
  #subscribers = new Set();
  #limit;

  constructor({ limit = 128 } = {}) {
    this.#limit = Number.isInteger(limit) && limit > 0 ? limit : 128;
    this.epoch = randomUUID();
  }

  get lastSeq() {
    return this.#seq;
  }

  get oldestSeq() {
    return this.#events.length > 0 ? this.#events[0].seq : this.#seq + 1;
  }

  get subscriberCount() {
    return this.#subscribers.size;
  }

  /** Snapshot of retained sequenced events for Remote stream baseline replay. */
  recentEvents() {
    return [...this.#events];
  }

  /** Append one notification; returns the sequenced event. */
  publish(payload) {
    const event = Object.freeze({ ...payload, seq: ++this.#seq, epoch: this.epoch });
    this.#events.push(event);
    while (this.#events.length > this.#limit) this.#events.shift();
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber.push(event);
      } catch {
        // A closed stream is dropped by its own close callback.
      }
    }
    return event;
  }

  /** Replay events after a client cursor. A gap returns reset=true instead of stale events. */
  replay(after, epoch = undefined) {
    if (typeof epoch === 'string' && epoch !== '' && epoch !== this.epoch) {
      return { events: [], reset: true, cursor: this.#seq, epoch: this.epoch };
    }
    if (after === null || after === undefined || !Number.isFinite(after)) {
      return { events: [], reset: false, cursor: this.#seq, epoch: this.epoch };
    }
    if (after > this.#seq) return { events: [], reset: true, cursor: this.#seq, epoch: this.epoch };
    if (this.#events.length > 0 && after < this.oldestSeq - 1) {
      return { events: [], reset: true, cursor: this.#seq, epoch: this.epoch };
    }
    return {
      events: this.#events.filter((event) => event.seq > after),
      reset: false,
      cursor: this.#seq,
      epoch: this.epoch,
    };
  }

  /** Register a live stream. Subscriber: { push(event), close() }. */
  subscribe(subscriber) {
    this.#subscribers.add(subscriber);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#subscribers.delete(subscriber);
    };
  }

  close() {
    for (const subscriber of [...this.#subscribers]) {
      this.#subscribers.delete(subscriber);
      try { subscriber.close(); } catch { /* already closed */ }
    }
    this.#events = [];
  }
}
