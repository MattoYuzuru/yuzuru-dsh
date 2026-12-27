import assert from 'node:assert/strict'
import test from 'node:test'
import { heal } from '../src/heal/index.js'
import { fallbackScope, fenceScope } from '../src/state.js'

const DRIPO_VISUAL = JSON.stringify({
  v: 1,
  title: 'Ведомость по ДЗ — многопоточное программирование',
  subtitle: 'Итоги проверки работ',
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
})

test('heal(json) recovers valid and extra-root-key visual/chart payloads with strong signatures', () => {
  const r1 = heal('json', DRIPO_VISUAL)
  assert.equal(r1.status, 'clean')
  assert.equal(r1.lang, 'dsh-visual')

  const extraKey = heal('json', JSON.stringify({ v: 1, id: 'extra-root-key', blocks: [{ type: 'text', text: 'hi' }] }))
  assert.notEqual(extraKey.status, 'unrelated')
  assert.equal(extraKey.lang, 'dsh-visual')
  assert.equal(extraKey.value.blocks[0].text, 'hi')

  const chart = heal('json', JSON.stringify({
    type: 'bar',
    title: 'Продажи',
    labels: ['Янв', 'Фев'],
    series: [{ name: 'Итого', data: [12, 18] }],
    unit: 'шт.',
  }))
  assert.equal(chart.status, 'clean')
  assert.equal(chart.lang, 'dsh-chart')
})

test('heal(json/js) leaves ordinary, EditorJS, empty-blocks, and non-visual code fences untouched', () => {
  const cases = [
    '',
    '{}',
    '[]',
    'not json',
    JSON.stringify({ name: 'pkg', version: '1.0.0', dependencies: { react: '^19.0.0' } }),
    JSON.stringify({ v: 2, blocks: [{ type: 'text', text: 'hi' }] }),
    JSON.stringify({ v: 1, blocks: [{ type: 'paragraph', text: 'EditorJS-like' }] }),
    JSON.stringify({ v: 1, blocks: [] }),
    JSON.stringify({ type: 'bar', title: 'Missing labels', series: [{ name: 'A', data: [1] }] }),
  ]
  for (const sample of cases) {
    assert.equal(heal('json', sample).status, 'unrelated', `expected unrelated for ${sample.slice(0, 60)}`)
  }
  assert.equal(heal('js', DRIPO_VISUAL).status, 'unrelated', 'code fence js must never be hijacked')
})

test('fallbackScope isolates fallback/healed blocks without perturbing fenceScope indices', () => {
  const fenceNode = { closest: q => (q.includes('think') ? null : container) }
  const fbA = { closest: q => (q.includes('think') ? null : container) }
  const fbB = { closest: q => (q.includes('think') ? null : container) }
  const thinkFb = { closest: () => container }
  const container = {
    dataset: { chatFlowKey: '14:assistant-step1:2', chatFlowKind: 'assistant-step' },
    querySelectorAll: selector => (selector.includes('fence') ? [fenceNode] : [thinkFb, fbA, fbB]),
  }

  assert.equal(fenceScope(fenceNode, 's1'), JSON.stringify(['s1', '14:assistant-step1:2', 0, 1]))
  assert.equal(fallbackScope(thinkFb, 's1'), null)
  assert.equal(fallbackScope(fbA, 's1'), JSON.stringify(['json-fallback', 's1', '14:assistant-step1:2', 0, 2]))
  assert.equal(fallbackScope(fbB, 's1'), JSON.stringify(['json-fallback', 's1', '14:assistant-step1:2', 1, 2]))
  assert.notEqual(fallbackScope(fbA, 's1'), fallbackScope(fbA, 's2'))
})
