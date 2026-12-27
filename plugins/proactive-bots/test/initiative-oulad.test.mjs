import test from 'node:test';
import assert from 'node:assert/strict';
import { replay } from './initiative-oulad.mjs';

// Count of submissions by days before nominal deadline (<0, 0..7, >=8).
// Adapted from Kuzilek J., Hlosta M., Zdrahal Z. (2015), Open University
// Learning Analytics dataset, UCI, https://doi.org/10.24432/C5KK69
// CC BY 4.0, https://creativecommons.org/licenses/by/4.0/; see docs/initiative.ru.md.
const histogram = [49311, 29469, 25846, 10455, 5567, 3389, 2335, 1881, 1730, 37061];

test('OULAD daily replay measures potential card exposure and sensitivity of the governor adapter', () => {
  assert.equal(histogram.reduce((a, b) => a + b), 167044);
  const results = replay(histogram);
  assert.equal(results.governor.cardDays, 927780);
  assert.equal(results.governor_digest.cardDays, 0);
  assert.equal(results.off.cardDays, 0);
  assert.deepEqual(results.reserved, results.governor_low);
  assert.deepEqual(results.assertive, results.prepare);
  for (const [mode, days] of [['reserved', 1], ['balanced', 3], ['assertive', 7]]) {
    const expected = histogram.slice(0, days + 1);
    assert.equal(results[mode].late, histogram[0]);
    assert.equal(results[mode].leadDays, days);
    assert.equal(results[mode].surfaced, expected.reduce((sum, count) => sum + count));
    assert.equal(results[mode].cardDays, expected.reduce((sum, count, bucket) =>
      sum + count * (days - Math.max(0, bucket - 1)), 0));
  }
});

test('OULAD sparse checks expose the cost of a short horizon', () => {
  const results = replay(histogram, [6, 3]);
  assert.equal(results.reserved.late, 0);
  assert.equal(results.balanced.late, 49311);
  assert.equal(results.balanced.surfaced, 115081);
  assert.equal(results.assertive.cardDays, 241453);
  assert.equal(results.assertive.leadDays, 6);
});
