import assert from 'node:assert/strict';
import test from 'node:test';
import { NotificationHub } from '../core/event-hub.js';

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

test('hub resets instead of serving a stale buffer gap, exposes recentEvents, and notifies subscribers on close', () => {
  const hub = new NotificationHub({ limit: 2 });
  const received = [];
  let closed = 0;
  const off = hub.subscribe({ push: (event) => received.push(event), close: () => { closed += 1; } });
  hub.publish({ type: 'turn-end', sessionId: 'a' });
  hub.publish({ type: 'turn-end', sessionId: 'b' });
  hub.publish({ type: 'turn-end', sessionId: 'c' });
  assert.deepEqual(received.map((e) => e.sessionId), ['a', 'b', 'c']);
  assert.deepEqual(hub.recentEvents().map((e) => e.sessionId), ['b', 'c']);
  assert.equal(hub.replay(0).reset, true, 'events 1 was evicted, so replay must reset');
  assert.equal(hub.replay(1).reset, false, 'a cursor at the evicted event still continues cleanly');
  assert.deepEqual(hub.replay(1).events.map((e) => e.sessionId), ['b', 'c']);
  assert.deepEqual(hub.replay(2).events.map((e) => e.sessionId), ['c']);
  off();
  assert.equal(closed, 0, 'unsubscribing does not close a stream owned by someone else');
  hub.close();
  assert.equal(received.length, 3);
  assert.deepEqual(hub.recentEvents(), []);
});
