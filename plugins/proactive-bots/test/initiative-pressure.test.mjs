import test from 'node:test';
import assert from 'node:assert/strict';
import { assignmentLookahead } from '../core/governor/assignment-lookahead.js';

const now = new Date('2026-03-08T06:59:55Z');
const after = ms => new Date(+now + ms).toISOString();
const at = (id, ms, hours = 2) => ({
  id, botId: 'dot', status: 'active', nextCheckAt: after(ms),
  deadlineAt: hours ? after(hours * 3_600_000) : null,
  steps: [{ status: 'pending' }],
  assignment: { version: 1, activatedAt: after(-60_000), cadenceMinutes: 60 },
});
const look = (missions, style = 'assertive') => assignmentLookahead(missions, { botId: 'dot', style, now });

test('competing starts without coinciding deadlines include a queue with no deadlines, but no other Dot or inactive work', () => {
  const task = at('one', 5_000);
  const later = at('later', 34_999, null);
  assert.equal(look([task, later]).length, 1);
  assert.equal(look([task, later])[0].reason, 'overlap');
  assert.equal(look([task, later])[0].startConflict, true);
  for (const style of ['balanced', 'reserved']) assert.equal(look([task, later], style)[0].reason, 'deadline');
  for (const other of [
    at('other', 35_000, null), { ...later, botId: 'other' }, { ...later, status: 'paused' },
    { ...later, deadlineAt: after(-1) }, { ...later, steps: [{ status: 'done' }] },
    { ...later, assignment: { ...later.assignment, activatedAt: null } },
    { ...later, assignment: { ...later.assignment, inFlight: { runId: 'active' } } },
  ]) assert.equal(look([task, other])[0].reason, 'deadline');
  assert.equal(look([task, at('two', 5_000)])[0].startConflict, undefined);
  assert.equal(look([at('a', -10_000), at('b', 29_999, 3)])[0].startConflict, true);
  const cards = look([at('a', 0), at('b', 29_999, 3), at('c', 30_000, 4)]);
  assert.deepEqual(cards.map(c => c.concurrent), [2, 3, 2]);
});

test('queue pressure matches pairwise comparison including identical starts and timezone offsets', () => {
  const queue = Array.from({ length: 240 }, (_, n) =>
    at('row-' + n, n * 79_001 % 1_370_000 - 40_000, 1 + n / 50));
  queue[0].nextCheckAt = '2026-03-08T03:00:00-04:00';
  queue[1].nextCheckAt = '2026-03-08T07:00:00Z';
  const cards = look(queue.reverse(), 'prepare');
  assert.equal(cards.length, queue.length);
  const release = m => Math.max(+now, Date.parse(m.nextCheckAt));
  for (const m of queue) {
    const matches = queue.filter(n => Math.abs(release(m) - release(n)) < 30_000);
    const card = cards.find(c => c.missionId === m.id);
    assert.equal(card.concurrent ?? 1, matches.length);
  }
});

test('a known schedule problem takes precedence over queue pressure, with an exclusive next start limit', () => {
  const task = at('task', 60_000, 2);
  task.steps = Array.from({ length: 3 }, () => ({ status: 'pending' }));
  const [risk] = look([task, at('later', 60_000, 4)]);
  assert.equal(risk.reason, 'cadence');
  assert.equal(risk.startBeforeAt, now.toISOString());
  assert.equal(risk.earliestLastStepAt, after(2 * 3_600_000 + 60_000));
});
