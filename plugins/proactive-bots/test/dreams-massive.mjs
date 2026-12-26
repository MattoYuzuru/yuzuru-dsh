// Offline corpus evaluation only. Never fetch data or run during npm test.
// Usage and licence in docs/dreams.ru.md.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { detectDreamSignals } from '../core/memory/dream-patterns.js';

const root = process.argv[2];
if (!root) throw new Error('Provide the extracted MASSIVE 1.1 data directory');
for (const locale of ['en-US', 'ru-RU']) {
  const cases = readFileSync(join(root, locale + '.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.partition === 'test' && row.locale === locale);
  assert.equal(cases.length, 2974);
  for (const [pattern, intent] of [['weather', 'weather_query'], ['agenda', 'calendar_']]) {
    let tp = 0, fp = 0, fn = 0;
    for (const { utt, intent: label } of cases) {
      const expected = label.startsWith(intent);
      const found = detectDreamSignals(utt).signals.includes(pattern);
      if (found && expected) tp++;
      else if (found) fp++;
      else if (expected) fn++;
    }
    const precision = tp / (tp + fp), recall = tp / (tp + fn);
    console.log(JSON.stringify({ locale, pattern, n: cases.length, tp, fp, fn, precision, recall }));
    assert.ok(tp > 0 && precision > 0.75, 'Insufficient precision');
  }
}
