import test from 'node:test';
import assert from 'node:assert/strict';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { frames } from '../core/transport/follow.js';

test('live-only frames advance the cursor without evicting state, replaying audio or retaining information about an open window', async t => {
  const bus = new ProactiveEventBus({ maxHistory: 3 });
  const ac = new AbortController();
  const watch = frames(bus, () => ({ ok: true }), ac.signal);
  t.after(async () => { ac.abort(); await watch.return(); });
  assert.equal((await watch.next()).value.type, 'baseline');
  const first = bus.publish('call.started', { callId: 'private-test' });
  assert.equal((await watch.next()).value.id, first.id);
  let liveCount = 0;
  const off = bus.subscribeTopic('call.tts.chunk', () => liveCount++);
  const pcm16Base64 = 'a'.repeat(65_536);
  for (let i = 0; i < 540; i++) {
    bus.publish('call.tts.chunk', { pcm16Base64, turnId: 'audio' });
    assert.equal((await watch.next()).value.payload.pcm16Base64.length, 65_536);
  }
  off();
  assert.equal(liveCount, 540);
  for (const type of ['call.fast.delta', 'call.transcript.final', 'call.transcript.partial', 'call.tts.unavailable']) {
    bus.publish(type, { visual: true, text: 'synthetic-screen' });
    assert.equal((await watch.next()).value.payload.text, 'synthetic-screen');
  }
  const last = bus.publish('call.ended', { callId: 'private-test' });
  assert.equal((await watch.next()).value.id, last.id);
  assert.equal(bus.currentSeq, 546);
  assert.deepEqual(bus.eventsSince(), [first, last]);
  assert.deepEqual(bus.eventsSince(first.id), [last]);
  assert.deepEqual(bus.eventsSince(last.id), []);
  assert.doesNotMatch(JSON.stringify(bus._history), /synthetic-screen|pcm16/);
});
