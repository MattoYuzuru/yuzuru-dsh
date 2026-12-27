import { test } from 'node:test'
import assert from 'node:assert/strict'
import { examples } from '../gallery/examples.js'
import outputs from './fixtures/model-outputs.json' with { type: 'json' }
import { guidance } from '../prompt.js'
import { apply } from '../index.js'
import { fenceScope, snapshot, parseData, storageKey } from '../src/state.js'
import { validateA2UI } from '../src/a2ui.js'
import { validateWidget } from '../src/widgets.js'
import { validateChart } from '../src/chart.js'
import { validateDiagram } from '../src/diagram.js'
import { validateVisual } from '../src/visual.js'

const validators = { 'dsh-ui': validateWidget, 'dsh-chart': validateChart, a2ui: validateA2UI, 'dsh-visual': validateVisual }
for (const { lang, id, source } of [...examples, ...outputs]) {
  test('validate ' + id, () => {
    if (lang === 'mermaid') validateDiagram(source)
    else validators[lang](parseData(source))
  })
}

test('system section gates strictly off subagents and provides ctx.chatUi service', () => {
  let section
  const provided = {}
  const ctx = {
    systemPrompt: { section: value => { section = value } },
    provide(name) { if (name === 'chatUi') provided.declared = true },
    set(name, val) { provided[name] = val },
  }
  apply(ctx)
  assert.ok(ctx.chatUi)
  assert.equal(ctx.chatUi.version, '0.3.3')
  assert.equal(ctx.chatUi.getGuidance({ surface: 'external' }), guidance)
  assert.equal(section.interpolate, false)
  assert.equal(section.text({ agent: {} }), guidance)
  assert.equal(section.text({}), '')
  assert.equal(section.text({ agent: {}, isSubagent: true }), '')
  assert.equal(section.text({ agent: { isSubagent: true } }), '')
  assert.equal(section.text({ agent: {}, scope: 'subagent:worker' }), '')
  assert.equal(section.text({ agent: {}, session: { parentId: 'root' } }), '')
  assert.equal(section.text({ agent: {}, subagent: true }), '')
})

test('historical live route fixtures remain valid', () => {
  assert.equal(outputs.length, 12)
  for (const o of outputs) {
    assert.ok(typeof o.systemSha256 === 'string' && o.systemSha256.length === 64)
    if (o.lang === 'dsh-chart') assert.deepEqual(parseData(o.source).series[0].data, [14, 21, 17, 26])
    if (o.lang === 'dsh-ui') assert.deepEqual(parseData(o.source), { v: 1, template: 'mortgage', priceRub: 9600000, downRub: 2400000, annualPct: 11.5, years: 18 })
    if (o.lang === 'a2ui') assert.deepEqual(parseData(o.source).createSurface.dataModel, { city: 'Казань', direct: false })
  }
})

test('local state expires, isolates sessions, distinguishes repeated fences and detects stale writes', () => {
  const map = new Map(), storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
  const node = { dataset: { chatFlowKey: 'answer', chatFlowKind: 'assistant-step' }, querySelectorAll: () => [a, b] }
  const a = { closest: q => (q.includes('think') ? null : node) }, b = { ...a }
  const before = fenceScope(a, 's1'), reasoning = { closest: () => node }
  node.querySelectorAll = () => [reasoning, a, b]
  assert.equal(fenceScope(reasoning, 's1'), null)
  assert.equal(fenceScope(a, 's1'), before)
  assert.notEqual(fenceScope(a, 's1'), fenceScope(b, 's1'))
  assert.notEqual(fenceScope(a, 's1'), fenceScope(a, 's2'))
  const key = storageKey(fenceScope(a, 's1'), 'dsh-ui', 'example')
  node.dataset.chatGroupPart = 'reasoning'
  assert.equal(fenceScope(a, 's1'), null)
  const first = snapshot(key, storage, () => 100), other = snapshot(key, storage, () => 101)
  first.save({ monthly: 2 })
  assert.throws(() => other.save({ monthly: 3 }))
  assert.equal(snapshot(key, storage, () => 102).state.monthly, 2)
  assert.deepEqual(snapshot(key, storage, () => 4e9).state, {})
  assert.throws(() => snapshot(null, storage).save({}))
})

test('untrusted markup, callbacks, directives, excessive inputs and prototype keys rejected', () => {
  for (const line of ['click x callback', 'A[<script>alert(1)</script>]', '%%{init:{}}%%', 'A@{img: "x"}', 'style A fill:red', 'href https://example.com', 'x'.repeat(12345)]) {
    assert.throws(() => validateDiagram('graph LR\n' + line))
  }
  for (const raw of ['{"__proto__":{}}', '[1e2000]', '['.repeat(55) + '0' + ']'.repeat(55), ' '.repeat(262145)]) {
    assert.throws(() => parseData(raw))
  }
})

test('diagram limits include standalone nodes and distinguish names from directives', () => {
  validateDiagram('sequenceDiagram\nAPI->>Data: Query')
  validateDiagram('flowchart LR\nA["Click to continue"] --> B')
  assert.throws(() => validateDiagram('graph LR;' + Array.from({ length: 250 }, (_, i) => 'n' + i).join(';')))
  assert.throws(() => validateDiagram('graph LR;A-->B;click B callback'))
})

test('no file, network, dynamic code or SDK dependencies in local schema, heal, and render modules', async () => {
  const { readFile, readdir } = await import('node:fs/promises')
  const healFiles = (await readdir(new URL('../src/heal/', import.meta.url)))
    .filter(f => f.endsWith('.js'))
    .map(f => `src/heal/${f}`)
  const modules = [
    'src/widgets.js', 'src/state.js', 'src/chart.js', 'src/visual.js',
    'src/visual-source.js', 'src/diagram-layout.js', 'src/a2ui.js', 'src/a2ui-widgets.js',
    'src/render.js', ...healFiles,
  ]
  for (const name of modules) {
    const source = await readFile(new URL('../' + name, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\b(?:fetch|eval|Function|WebSocket|XMLHttpRequest|require|import)\s*\(|\bnode:|\.innerHTML\s*=/, name)
    for (const [, path] of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      assert.match(path, /^(?:\.\.?\/[\w./-]+(?:\.c?js|\.json)?)$/, `${name} -> ${path}`)
    }
  }
})
