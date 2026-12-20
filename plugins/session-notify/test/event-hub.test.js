import assert from 'node:assert/strict';
import test from 'node:test';
import { handleEventsRequest, NotificationHub } from '../core/event-hub.js';

test('hub sequences events and replays only events after a cursor', () => {
  const hub = new NotificationHub({ limit: 3 });
  hub.publish({ type: 'turn-end', sessionId: 'a' });
  hub.publish({ type: 'turn-end', sessionId: 'b' });
  const liveOnly = hub.replay(null);
  assert.deepEqual(liveOnly.events, []);
  assert.equal(liveOnly.reset, false);
  assert.equal(liveOnly.cursor, 2);
  assert.equal(liveOnly.epoch, hub.epoch);
  assert.deepEqual(hub.replay(1).events.map((e) => e.sessionId), ['b']);
  assert.equal(hub.replay(2).events.length, 0);
  assert.equal(hub.replay(99).reset, true);
});

test('a cursor from a previous Host epoch resets instead of colliding with new sequence numbers', () => {
  const oldHub = new NotificationHub();
  oldHub.publish({ type: 'turn-end', sessionId: 'a' });
  oldHub.publish({ type: 'turn-end', sessionId: 'b' });
  const newHub = new NotificationHub();
  newHub.publish({ type: 'turn-end', sessionId: 'c' });
  newHub.publish({ type: 'turn-end', sessionId: 'd' });
  assert.notEqual(newHub.epoch, oldHub.epoch);
  const stale = newHub.replay(2, oldHub.epoch);
  assert.equal(stale.reset, true);
  assert.equal(stale.cursor, 2);
  assert.equal(newHub.replay(2, newHub.epoch).reset, false);
});

test('hub resets instead of serving a stale buffer gap and notifies subscribers', () => {
  const hub = new NotificationHub({ limit: 2 });
  const received = [];
  let closed = 0;
  const off = hub.subscribe({ push: (event) => received.push(event), close: () => { closed += 1; } });
  hub.publish({ type: 'turn-end', sessionId: 'a' });
  hub.publish({ type: 'turn-end', sessionId: 'b' });
  hub.publish({ type: 'turn-end', sessionId: 'c' });
  assert.deepEqual(received.map((e) => e.sessionId), ['a', 'b', 'c']);
  assert.equal(hub.replay(0).reset, true, 'events 1 was evicted, so replay must reset');
  assert.equal(hub.replay(1).reset, false, 'a cursor at the evicted event still continues cleanly');
  assert.deepEqual(hub.replay(1).events.map((e) => e.sessionId), ['b', 'c']);
  assert.deepEqual(hub.replay(2).events.map((e) => e.sessionId), ['c']);
  off();
  assert.equal(closed, 0, 'unsubscribing does not close a stream owned by someone else');
  hub.close();
  assert.equal(received.length, 3);
});

test('SSE handler emits cursor, backlog, live events, and closes on abort', async () => {
  const hub = new NotificationHub();
  hub.publish({ type: 'turn-end', sessionId: 'before' });
  const abort = new AbortController();
  const request = new Request('http://127.0.0.1/events?after=0', { signal: abort.signal });
  const response = handleEventsRequest(hub, request, 10000);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  const readFrame = async () => {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    frames.push(...decoder.decode(value).split('\n\n').filter(Boolean));
  };
  await readFrame();
  if (frames.length < 2) await readFrame();
  assert.match(frames[0], /"sessionId":"before"/);
  assert.match(frames[1], /"type":"cursor"/);
  hub.publish({ type: 'turn-end', sessionId: 'live' });
  await readFrame();
  assert.match(frames[2], /"sessionId":"live"/);
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hub.subscriberCount, 0, 'an aborted request unsubscribes without requiring reader.cancel()');
  // A closed stream must not receive later events.
  hub.publish({ type: 'turn-end', sessionId: 'after-abort' });
  assert.equal(frames.length, 3);
});

test('cancelling the SSE reader drops the subscription and its abort listener', async () => {
  const hub = new NotificationHub();
  const request = new Request('http://127.0.0.1/events');
  const response = handleEventsRequest(hub, request, 10000);
  const reader = response.body.getReader();
  await reader.read(); // cursor
  assert.equal(hub.subscriberCount, 1);
  await reader.cancel();
  assert.equal(hub.subscriberCount, 0);
  hub.publish({ type: 'turn-end', sessionId: 'ignored' });
  assert.equal(hub.subscriberCount, 0);
});

test('SSE handler resets for an evicted cursor and closes when the hub disposes', async () => {
  const hub = new NotificationHub({ limit: 1 });
  hub.publish({ type: 'turn-end', sessionId: 'a' });
  hub.publish({ type: 'turn-end', sessionId: 'b' });
  const request = new Request('http://127.0.0.1/events?after=0');
  const response = handleEventsRequest(hub, request, 10000);
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /"type":"reset"/);
  assert.match(first, /"seq":2/);
  hub.close();
  const end = await reader.read();
  assert.equal(end.done, true);
});
