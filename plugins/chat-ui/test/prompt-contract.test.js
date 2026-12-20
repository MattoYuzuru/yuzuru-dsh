import assert from 'node:assert/strict';
import test from 'node:test';
import { guidance } from '../prompt.js';
import { validateWidget } from '../src/widgets.js';

test('prompt keeps the required discriminators and validator-safe field lists', () => {
  assert.match(guidance, /```dsh-visual/);
  assert.match(guidance, /never ```json/i);
  assert.match(guidance, /fence `mermaid`/);
  assert.match(guidance, /fence `dsh-chart` \(not `json`\)/);
  assert.match(guidance, /fence `dsh-ui`/);
  assert.match(guidance, /fence `a2ui`/);
  assert.match(guidance, /no Markdown links, URLs, or HTML/i);
  assert.match(guidance, /template: mortgage\{priceRub,downRub,annualPct,years\}/);
  assert.doesNotMatch(guidance, /mortgage\{title/);
  assert.match(guidance, /cinema alone \{"v":1,"template":"cinema"\}/);
  assert.match(guidance, /rows:\["\.\.\.\.","\.\.xx"\]/);
  assert.match(guidance, /"@path":"\/city"/);
  assert.match(guidance, /value:number>=0/);
  assert.match(guidance, /grid\/process\/segments\/vote need ≥2/);
  assert.match(guidance, /XML-escape & as &amp;/);
});

test('prompt examples for all five dsh-ui templates pass the real widget validator', () => {
  const payloads = [
    { v: 1, template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 },
    { v: 1, template: 'calculator', title: 'Расходы', inputs: [
      { id: 'days', label: 'Дни', min: 1, max: 30, step: 1, value: 7 },
    ], result: { label: 'Стоимость', unit: '₽', expression: ['*', 'days', 500] } },
    { v: 1, template: 'compare', title: 'Выбор', criteria: [{ id: 'speed', label: 'Скорость' }],
      options: [{ label: 'A', scores: { speed: 5 } }, { label: 'B', scores: { speed: 3 } }] },
    { v: 1, template: 'seats', title: 'Демо', session: '19:30', priceRub: 550, limit: 2, rows: ['....', '..xx'] },
    { v: 1, template: 'cinema' },
  ];
  for (const payload of payloads) assert.equal(validateWidget(payload), payload);
});
