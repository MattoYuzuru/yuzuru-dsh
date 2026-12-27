import assert from 'node:assert/strict'
import test from 'node:test'
import { clearHealCache, getHealCacheStats, heal } from '../src/heal/index.js'
import { runReaderPass } from '../src/heal/reader.js'
import { recordTelemetry, summarizeTelemetry, TELEMETRY_KEY } from '../src/heal/telemetry.js'
import { repairMermaidSource } from '../src/heal/coerce.js'
import { sanitizeSvgAttributes, validateVisual } from '../src/visual.js'
import { parseData, prune } from '../src/state.js'
import { mount } from '../src/render.js'
import { examples } from '../gallery/examples.js'

test('corpus case 1: missing } in process item + premature root close repairs without loss', () => {
  clearHealCache()
  const broken = '{"v":1,"title":"Pipeline","blocks":[{"type":"process","items":[{"title":"Step 1","text":"A"},{"title":"Step 2","text":"B"},{"title":"Step 3","text":"C"}]},{"type":"note","text":"Tail"}]}'
  const mutated = broken.replace('{"title":"Step 3","text":"C"}]},', '{"title":"Step 3","text":"C"]}]},')
  const res = heal('dsh-visual', mutated)
  assert.equal(res.status, 'repaired')
  assert.equal(res.value.blocks.length, 2)
  assert.equal(res.value.blocks[0].items.length, 3)
  assert.equal(res.value.blocks[1].text, 'Tail')
})

test('corpus case 2: premature root close followed by remaining blocks repairs cleanly', () => {
  const broken = '{"v":1,"title":"Git","blocks":[{"type":"text","text":"Hosted on GitHub."}]},{"type":"heading","text":"Next"},{"type":"note","text":"Details"}]}'
  const res = heal('dsh-visual', broken)
  assert.equal(res.status, 'repaired')
  assert.equal(res.value.blocks.length, 3)
  assert.deepEqual(res.value.blocks.map(b => b.type), ['text', 'heading', 'note'])
})

test('corpus cases 3 & 4: bars > 12 splits via list_split, checklist 371 chars passes, >600 truncates cleanly', () => {
  const manyBars = {
    v: 1,
    blocks: [{
      type: 'bars',
      title: 'Metrics',
      items: Array.from({ length: 14 }, (_, i) => ({ label: `Item ${i + 1}`, value: i + 1 })),
    }],
  }
  const resBars = heal('dsh-visual', JSON.stringify(manyBars))
  assert.equal(resBars.status, 'repaired')
  assert.ok(resBars.repairs.includes('list_split'))
  assert.equal(resBars.value.blocks.length, 2)
  assert.equal(resBars.value.blocks[0].type, 'bars')
  assert.equal(resBars.value.blocks[1].type, 'bars')
  assert.equal(resBars.value.blocks[0].items.length, 12)
  assert.equal(resBars.value.blocks[1].items.length, 2)

  const longCheck371 = 'Пункт '.repeat(61).slice(0, 371)
  const checkRes = heal('dsh-visual', JSON.stringify({ v: 1, blocks: [{ type: 'checklist', items: [longCheck371] }] }))
  assert.equal(checkRes.status, 'clean')

  const longCheck700 = 'слово '.repeat(120)
  const truncRes = heal('dsh-visual', JSON.stringify({ v: 1, blocks: [{ type: 'checklist', items: [longCheck700] }] }))
  assert.equal(truncRes.status, 'partial')
  assert.ok(truncRes.value.blocks[0].items[0].length <= 600)
  assert.ok(truncRes.repairs.includes('text_truncated'))
})

test('reader r2 (afterValue ] instead of }), r3 (object_opened without {), and no-op invariant on valid JSON', () => {
  const r2 = '{"v":1,"blocks":[{"type":"metrics","items":[{"label":"Score","value":42]},"type":"note","text":"Kept"}]}'
  const resR2 = heal('dsh-visual', r2)
  assert.notEqual(resR2.status, 'degraded')
  assert.equal(resR2.value.blocks.length, 2)

  const r3 = '{"v":1,"blocks":[{"type":"text","text":"First"}]},"type":"heading","text":"Recovered"}]}'
  const resR3 = heal('dsh-visual', r3)
  assert.equal(resR3.status, 'repaired')
  assert.equal(resR3.value.blocks.length, 2)
  assert.equal(resR3.value.blocks[1].text, 'Recovered')

  for (const ex of examples) {
    if (ex.lang === 'mermaid') continue
    const before = ex.source
    const pass = runReaderPass(before)
    assert.equal(pass.text, before, `reader must be exact no-op on valid example ${ex.id}`)
    assert.deepEqual(pass.repairs, [])
    const healed = heal(ex.lang, before)
    assert.equal(healed.status, 'clean', `expected clean for ${ex.id}`)
    assert.deepEqual(healed.value, parseData(before))
  }
})

test('syntax repairs cover BOM, comments, single/smart quotes, bare keys, trailing commas, literals, numbers, __proto__, NDJSON, and prose', () => {
  const messy = `\uFEFFHere is the summary:\n\`\`\`json\n{\n  // comment\n  v: 1,\n  'title': “My Note”,\n  "__proto__": {"polluted": true},\n  blocks: [\n    { type: 'callout', tone: 'danger', icon: 'aim', text: 'Done: \\_ok', extra: True, },\n  ],\n}\n\`\`\`\nEnjoy!`
  const res = heal('dsh-visual', messy)
  assert.ok(['repaired', 'partial'].includes(res.status))
  assert.equal(res.value.blocks[0].type, 'callout')
  assert.equal(res.value.blocks[0].tone, 'rose')
  assert.equal(res.value.blocks[0].icon, 'target')

  const ndjson = '{"v":1,"blocks":[{"type":"text","text":"A"}]}\n{"v":1,"blocks":[{"type":"text","text":"B"}]}'
  const merged = heal('dsh-visual', ndjson)
  assert.equal(merged.value.blocks.length, 2)
  assert.ok(merged.repairs.includes('ndjson_split'))
})

test('islands recovers 20 card x 10 children (>180 blocks) cleanly within validateVisual budget', () => {
  const doc = {
    v: 1,
    blocks: Array.from({ length: 20 }, (_, i) => ({
      type: 'card',
      title: `Card ${i}`,
      children: Array.from({ length: 10 }, (_, j) => ({ type: 'text', text: `Leaf ${i}-${j}` })),
    })),
  }
  const res = heal('dsh-visual', JSON.stringify(doc))
  assert.equal(res.status, 'partial')
  assert.doesNotThrow(() => validateVisual(res.value))
})

test('all_blocks_dropped degrades to text-card on canonical dsh-visual and returns unrelated on json', () => {
  const bad = JSON.stringify({ v: 1, blocks: [{ type: 'foo' }] })
  const canonical = heal('dsh-visual', bad)
  assert.equal(canonical.status, 'degraded')
  assert.ok(canonical.repairs.includes('all_blocks_dropped'))
  assert.equal(heal('json', bad).status, 'unrelated')
})

test('SVG quote-aware tokenizer allows > inside quoted attribute values and strips disallowed attributes safely', () => {
  const safeQuotedGt = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><text x="10" y="30" font-size="12" fill="currentColor">10 &gt; 5</text><rect x="0" y="0" width="10" height="10" fill="blue"/></svg>'
  assert.doesNotThrow(() => validateVisual({ v: 1, blocks: [{ type: 'svg', label: 'Expr', svg: safeQuotedGt }] }))

  const dirty = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" onclick="a > b"><rect x="0" y="0" width="10" height="10" data-evil=">" fill="red"/><text x="10" y="30">ok</text></svg>'
  const cleaned = sanitizeSvgAttributes(dirty)
  assert.ok(cleaned)
  assert.equal(cleaned.changed, true)
  assert.doesNotMatch(cleaned.svg, /onclick|data-evil/)
  assert.doesNotThrow(() => validateVisual({ v: 1, blocks: [{ type: 'svg', label: 'Clean', svg: cleaned.svg }] }))
})

test('chart coercion turns 0 valid series into visual table and mermaid heals directives/labels', () => {
  const noSeries = JSON.stringify({ type: 'bar', title: 'Empty', labels: ['A', 'B'], series: [] })
  const res = heal('dsh-chart', noSeries)
  assert.equal(res.status, 'partial')
  assert.equal(res.lang, 'dsh-visual')
  assert.equal(res.value.blocks[0].type, 'table')

  const dirtyMermaid = '%%{init:{"theme":"dark"}}%%\nflowchart LR\nA[Step (1): ok] --> B\nclick A callback\nstyle A fill:#f9f'
  const repaired = repairMermaidSource(dirtyMermaid)
  assert.ok(repaired)
  assert.match(repaired, /A\["Step \(1\): ok"\] --> B/)
  assert.doesNotMatch(repaired, /click|style|init/)
})

test('telemetry survives storage prune() under separate key prefix', () => {
  const map = new Map()
  const store = {
    get length() { return map.size },
    key: idx => [...map.keys()][idx] ?? null,
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: k => map.delete(k),
  }
  assert.equal(recordTelemetry({ scope: 's1', digest: 'd1', kind: 'visual', status: 'repaired', codes: ['missing_brace'] }, store), true)
  assert.equal(recordTelemetry({ scope: 's1', digest: 'd1', kind: 'visual', status: 'repaired', codes: ['missing_brace'] }, store), false)
  prune(store)
  const summary = summarizeTelemetry(store)
  assert.equal(summary.counts.repaired, 1)
  assert.ok(map.has(TELEMETRY_KEY))
})

test('render.js fail() keeps raw source hidden (code.hidden === true)', () => {
  const shadowChildren = []
  const mkNode = (tag) => {
    const el = {
      tagName: tag,
      hidden: false,
      attributes: new Map(),
      dataset: {},
      children: [],
      style: {},
      append(...c) { this.children.push(...c) },
      replaceChildren(...c) { this.children = [...c] },
      setAttribute(k, v) { this.attributes.set(k, v) },
      toggleAttribute(k, v) { if (v) this.attributes.set(k, ''); else this.attributes.delete(k) },
      querySelectorAll: () => [],
      remove() {},
    }
    return el
  }
  const host = {
    shadowRoot: { replaceChildren(...c) { shadowChildren.splice(0, shadowChildren.length, ...c) } },
    ownerDocument: { createElement: tag => mkNode(tag), defaultView: null },
    dataset: {},
    toggleAttribute() {},
  }
  mount(host, 'dsh-visual', '{"broken":')
  const box = shadowChildren[1]
  const pre = box.children.find(c => c.tagName === 'pre')
  const controls = box.children.find(c => c.className === 'iu-controls')
  const toggleBtn = controls.children.find(c => c.tagName === 'button')
  assert.equal(pre.hidden, true, 'raw source must stay collapsed on fail()')
  assert.equal(toggleBtn.attributes.get('aria-expanded'), 'false')

  // Readable text-card fallback on fail() when source contains extractable strings
  mount(host, 'dsh-visual', '{"title":"Broken Card","text":"Readable summary"')
  const errBox = shadowChildren[1].children.find(c => c.className === 'iu-main')?.children?.[0]
  assert.equal(errBox?.className, 'iu-error')
  const cardText = JSON.stringify(errBox)
  assert.match(cardText, /Broken Card/)
  assert.match(cardText, /Readable summary/)
})

test('Challenger 2 fixes: escaped quotes stay repaired, missing SVG label emits missing_filled, rev:1 ignored, orphan/array_opened/duplicate_key_merged work', () => {
  // Escaped quotes \" in repaired JSON must match unescaped object string without causing false 'partial'
  const withEscaped = `{ v: 1, blocks: [{ type: 'text', text: 'say "hi" cleanly' }], }`
  const escRes = heal('dsh-visual', withEscaped)
  assert.equal(escRes.status, 'repaired')
  assert.equal(escRes.value.blocks[0].text, 'say "hi" cleanly')

  // SVG missing label fills default and pushes missing_filled
  const svgMissingLabel = JSON.stringify({
    v: 1,
    blocks: [{ type: 'svg', svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="10" height="10"/></svg>' }],
  })
  const svgRes = heal('dsh-visual', svgMissingLabel)
  assert.equal(svgRes.status, 'repaired')
  assert.equal(svgRes.value.blocks[0].label, 'Иллюстрация')
  assert.ok(svgRes.repairs.includes('missing_filled'))

  // rev:1 and v:2 must stay unrelated in json fences
  assert.equal(heal('json', JSON.stringify({ rev: 1, blocks: [{ type: 'text', text: 'x' }] })).status, 'unrelated')
  assert.equal(heal('json', JSON.stringify({ v: 2, blocks: [{ type: 'text', text: 'x' }] })).status, 'unrelated')

  // orphan_key_dropped ("key":,)
  const orphan = '{"v":1,"title":,"blocks":[{"type":"text","text":"kept"}]}'
  const orphanRes = heal('dsh-visual', orphan)
  assert.equal(orphanRes.status, 'repaired')
  assert.ok(orphanRes.repairs.includes('orphan_key_dropped'))
  assert.equal(orphanRes.value.blocks[0].text, 'kept')

  // array_opened ("blocks":{...}])
  const arrOpen = '{"v":1,"blocks":{"type":"text","text":"one"},{"type":"note","text":"two"}]}'
  const arrRes = heal('dsh-visual', arrOpen)
  assert.equal(arrRes.status, 'repaired')
  assert.ok(arrRes.repairs.includes('array_opened'))
  assert.equal(arrRes.value.blocks.length, 2)

  // duplicate_key_merged
  const dup = '{"v":1,"blocks":[{"type":"text","text":"A"}],"blocks":[{"type":"note","text":"B"}]}'
  const dupRes = heal('dsh-visual', dup)
  assert.equal(dupRes.status, 'repaired')
  assert.ok(dupRes.repairs.includes('duplicate_key_merged'))
  assert.equal(dupRes.value.blocks.length, 2)
})

test('heal() 4 MB memo cap evicts oldest, clones cached values, handles heal_threw, and supports valid >65 KB dsh-ui/a2ui', () => {
  clearHealCache()
  // Valid >65 KB dsh-ui (padded whitespace) and a2ui (>65 KB payload) stay clean
  const bigWidget = JSON.stringify({ v: 1, template: 'mortgage', priceRub: 8000000, downRub: 2000000, annualPct: 12, years: 20 }) + ' '.repeat(70000)
  const wRes = heal('dsh-ui', bigWidget)
  assert.equal(wRes.status, 'clean')
  // Mutating returned object must NOT poison memoized cache
  wRes.value.priceRub = 123
  const wRes2 = heal('dsh-ui', bigWidget)
  assert.equal(wRes2.value.priceRub, 8000000)

  const bigA2ui = JSON.stringify({
    version: '1.0',
    createSurface: {
      surfaceId: 'big',
      catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
      components: [
        { id: 'root', component: 'Column', children: ['t1'] },
        { id: 't1', component: 'Text', text: 'x'.repeat(70000) },
      ],
    },
  })
  const aRes = heal('a2ui', bigA2ui)
  assert.equal(aRes.status, 'clean')

  // Fill memo > 4 MB and verify byte budget stays <= 4 MB
  clearHealCache()
  for (let i = 0; i < 30; i++) {
    const payload = JSON.stringify({ v: 1, blocks: [{ type: 'text', text: `item-${i}-` + 'z'.repeat(150000) }] })
    heal('dsh-visual', payload)
  }
  const stats = getHealCacheStats()
  assert.ok(stats.bytes <= 4 * 1024 * 1024, `memo bytes ${stats.bytes} exceeded 4 MB cap`)
  assert.ok(stats.entries < 30, 'oldest entries must be evicted under 4 MB cap')

  // heal_threw fallback
  const threw = heal('dsh-visual', '{"v":1,"blocks":[{"type":"text","text":"safe"}]}', '', {
    _testHook() { throw new Error('boom') },
  })
  assert.equal(threw.status, 'degraded')
  assert.deepEqual(threw.repairs, ['heal_threw'])
  assert.equal(threw.lang, 'dsh-visual')
})
