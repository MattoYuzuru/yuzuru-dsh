/** In-memory completion feed + its authenticated Server-Sent Events route. */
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

const SSE_HEADERS = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
});

function sseFrame(event) {
  return `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Build the streaming Fetch response for GET /api/session-notify/events.
 * `after` absent means live-only; a numeric cursor replays missed buffered events.
 */
export function handleEventsRequest(hub, request, keepAliveMs = 15000) {
  let after = null;
  let epoch = null;
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const raw = url.searchParams.get('after');
    if (raw !== null && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) after = parsed;
    }
    epoch = url.searchParams.get('epoch');
  } catch {
    after = null;
  }

  const encoder = new TextEncoder();
  let closeStream = () => {};
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let unsubscribe = () => {};
      let keepAlive = null;
      let signal = null;
      const onAbort = () => { close(); };
      const send = (event) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(sseFrame(event))); } catch { close(); }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (keepAlive !== null) clearInterval(keepAlive);
        unsubscribe();
        signal?.removeEventListener?.('abort', onAbort);
        try { controller.close(); } catch { /* already closed */ }
      };
      closeStream = close;

      const replay = hub.replay(after, epoch);
      if (replay.reset) {
        send({ type: 'reset', seq: replay.cursor, epoch: replay.epoch });
      } else {
        for (const event of replay.events) send(event);
        send({ type: 'cursor', seq: replay.cursor, epoch: replay.epoch });
      }

      unsubscribe = hub.subscribe({ push: send, close });
      keepAlive = setInterval(() => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { close(); }
      }, keepAliveMs);
      keepAlive.unref?.();
      signal = request.signal ?? null;
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (signal?.aborted === true) close();
    },
    cancel() {
      closeStream();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}
