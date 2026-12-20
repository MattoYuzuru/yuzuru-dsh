import assert from 'node:assert/strict';
import test from 'node:test';
import { detectJsonFence } from '../src/fallback.js';
import { fallbackScope, fenceScope } from '../src/state.js';

const DRIPO_VISUAL = JSON.stringify({
  v: 1,
  title: 'Ведомость по ДЗ — многопоточное программирование',
  subtitle: 'Рябушкин Матвей, БДРИП 241 · данные ведомости на 16 декабря',
  blocks: [
    { type: 'heading', text: 'Статус домашних заданий', level: 2 },
    {
      type: 'table',
      columns: ['ДЗ', 'Дедлайн', 'Статус', 'Оценка'],
      rows: [
        ['1', '14 октября', 'сдано', 10],
        ['3 — Библиотека метрик', '29 ноября, 23:59 МСК', 'НЕ сдано', '—'],
      ],
      caption: 'Все 5 ДЗ уже объявлены',
    },
    { type: 'callout', tone: 'rose', title: 'Единственное несданное — ДЗ №3', icon: 'flag', text: 'Java JDK 25' },
    {
      type: 'metrics',
      items: [
        { label: 'ДЗ (сумма)', value: 40, unit: 'б.', tone: 'green' },
        { label: 'Итог', value: 42.5, unit: 'б.', tone: 'blue' },
      ],
    },
  ],
});

test('detectJsonFence recovers valid dsh-visual and dsh-chart payloads', () => {
  assert.equal(detectJsonFence(DRIPO_VISUAL), 'dsh-visual');
  assert.equal(
    detectJsonFence(JSON.stringify({
      type: 'bar',
      title: 'Продажи',
      labels: ['Янв', 'Фев'],
      series: [{ name: 'Итого', data: [12, 18] }],
      unit: 'шт.',
    })),
    'dsh-chart',
  );
});

test('detectJsonFence leaves ordinary, invalid, ambiguous, and non-visual JSON untouched', () => {
  const cases = [
    '',
    '{}',
    '[]',
    'not json',
    JSON.stringify({ name: 'pkg', version: '1.0.0', dependencies: { react: '^19.0.0' } }),
    JSON.stringify({ v: 1, id: 'extra-root-key', blocks: [{ type: 'text', text: 'hi' }] }),
    JSON.stringify({ v: 2, blocks: [{ type: 'text', text: 'hi' }] }),
    JSON.stringify({ v: 1, blocks: [{ type: 'paragraph', text: 'EditorJS-like' }] }),
    JSON.stringify({ v: 1, blocks: [] }),
    JSON.stringify({ dataset: 'demo-monthly' }),
    JSON.stringify({ type: 'bar', title: 'Missing labels', series: [{ name: 'A', data: [1] }] }),
    JSON.stringify({ v: 1, template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 }),
    JSON.stringify({ v: 1, blocks: [{ type: 'text', text: 'x' }] }) + ' trailing',
    '{"v":1,"blocks":[{"type":"text","text":"' + 'a'.repeat(70000) + '"}]}',
  ];
  for (const sample of cases) {
    assert.equal(detectJsonFence(sample), null, `expected null for ${sample.slice(0, 60)}`);
  }
});

test('fallbackScope isolates fallback blocks without perturbing fenceScope indices', () => {
  const fenceNode = { closest: q => (q.includes('think') ? null : container) };
  const fbA = { closest: q => (q.includes('think') ? null : container) };
  const fbB = { closest: q => (q.includes('think') ? null : container) };
  const thinkFb = { closest: () => container };
  const container = {
    dataset: { chatFlowKey: '14:assistant-step1:2', chatFlowKind: 'assistant-step' },
    querySelectorAll: selector => (selector === '[data-iu-fence]' ? [fenceNode] : [thinkFb, fbA, fbB]),
  };

  assert.equal(fenceScope(fenceNode, 's1'), JSON.stringify(['s1', '14:assistant-step1:2', 0, 1]));
  assert.equal(fallbackScope(thinkFb, 's1'), null);
  assert.equal(fallbackScope(fbA, 's1'), JSON.stringify(['json-fallback', 's1', '14:assistant-step1:2', 0, 2]));
  assert.equal(fallbackScope(fbB, 's1'), JSON.stringify(['json-fallback', 's1', '14:assistant-step1:2', 1, 2]));
  assert.notEqual(fallbackScope(fbA, 's1'), fallbackScope(fbA, 's2'));
});
