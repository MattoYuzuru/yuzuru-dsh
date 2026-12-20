import assert from 'node:assert/strict';
import test from 'node:test';
import { isQuietSession, outcomeForReason, TurnTracker } from '../core/turn-tracker.js';

const session = { id: 's1', header: {} };
const ev = (type, data, time) => ({ type, data, time });

test('completed turn captures duration, max step, and cleaned response', () => {
  const tracker = new TurnTracker();
  assert.equal(tracker.ingest(session, ev('turn/start', { turn: 1 }, 1000)), null);
  tracker.ingest(session, ev('step/start', { turn: 1, step: 1 }, 1100));
  tracker.ingest(session, ev('step/start', { turn: 1, step: 6 }, 1600));
  tracker.ingest(session, ev('assistant/message', {
    turn: 1,
    step: 6,
    message: { content: [{ type: 'text', text: '## Finished\n**All good** in `app.js`.' }] },
  }, 2200));
  const result = tracker.ingest(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6200));
  assert.deepEqual(result, {
    sessionId: 's1', turn: 1, kind: 'done', reasonKind: 'completed', errorMessage: '',
    durationMs: 5200, steps: 6, response: 'Finished All good in app.js.',
  });
});

test('error, max-tokens and blocked stay distinct from completed', () => {
  assert.deepEqual(outcomeForReason({ kind: 'error', error: { message: '429 rate limited' } }), {
    kind: 'error', reasonKind: 'error', errorMessage: '429 rate limited',
  });
  assert.deepEqual(outcomeForReason({ kind: 'max-tokens' }), {
    kind: 'error', reasonKind: 'max-tokens', errorMessage: '',
  });
  assert.deepEqual(outcomeForReason({ kind: 'blocked' }), {
    kind: 'error', reasonKind: 'blocked', errorMessage: '',
  });
  for (const kind of ['aborted', 'interrupted', 'forked', 'unknown']) {
    assert.equal(outcomeForReason({ kind }), null, `${kind} must not produce a Done notification`);
  }
});

test('tracker survives a mid-turn plugin load with a missing start time', () => {
  const tracker = new TurnTracker();
  tracker.ingest(session, ev('step/start', { turn: 3, step: 2 }, 200));
  tracker.ingest(session, ev('assistant/message', { turn: 3, step: 3, message: { content: 'hello' } }, 300));
  const result = tracker.ingest(session, ev('turn/end', { turn: 3, reason: { kind: 'completed' } }, 500));
  assert.equal(result.durationMs, null);
  assert.equal(result.steps, 3);
  assert.equal(result.response, 'hello');
});

test('tracker keeps sessions independent and resets between turns', () => {
  const tracker = new TurnTracker();
  const other = { id: 's2', header: {} };
  tracker.ingest(session, ev('turn/start', { turn: 1 }, 0));
  tracker.ingest(session, ev('assistant/message', { turn: 1, step: 1, message: { content: 'first' } }, 10));
  tracker.ingest(other, ev('turn/start', { turn: 9 }, 0));
  tracker.ingest(other, ev('assistant/message', { turn: 9, step: 1, message: { content: 'other' } }, 10));
  const first = tracker.ingest(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 20));
  const second = tracker.ingest(other, ev('turn/end', { turn: 9, reason: { kind: 'completed' } }, 30));
  assert.equal(first.response, 'first');
  assert.equal(second.response, 'other');
  assert.equal(tracker.ingest(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 40)).response, '');
});

test('subagent and side sessions are quiet; drop clears in-flight state', () => {
  assert.equal(isQuietSession({ header: { origin: 'subagent' } }), true);
  assert.equal(isQuietSession({ header: { origin: 'side' } }), true);
  assert.equal(isQuietSession({ header: {} }), false);
  const tracker = new TurnTracker();
  tracker.ingest(session, ev('turn/start', { turn: 1 }, 0));
  tracker.drop('s1');
  const result = tracker.ingest(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 20));
  assert.equal(result.durationMs, null);
  assert.equal(result.response, '');
});
