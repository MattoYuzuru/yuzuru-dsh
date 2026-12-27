import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateDiagram } from '../src/diagram.js'
import { preferVertical, repairCrossEdge, verticalLayout } from '../src/diagram-layout.js'

let mermaid = null
try {
  mermaid = (await import('mermaid')).default
} catch {
  // Optional devDependency in standalone/file: installs
}

test('horizontal flowcharts can reflow without changing nodes, labels, or nested directions', () => {
  const body = '; subgraph G\n direction LR\n A["LR"] --> B\nend'
  assert.equal(verticalLayout('flowchart LR' + body), 'flowchart TD' + body)
  assert.equal(verticalLayout('graph RL' + body), 'graph BT' + body)
  for (const input of ['flowchart TB', 'graph TD', 'graph BT', 'sequenceDiagram\nA->>B: LR', 'mindmap\n LR']) {
    assert.equal(verticalLayout(input), null)
  }
  assert.equal(preferVertical(800, 1800, 410), true)
  assert.equal(preferVertical(1500, 1800, 410), false)
  assert.equal(preferVertical(350, 600, 1200), false)
  assert.equal(preferVertical(0, 600, 320), false)
})

test('the bundled Mermaid parser accepts the recovered dotted cross, unlike the malformed edge', { skip: !mermaid }, async () => {
  const source = 'flowchart TD\n A -.x.- B\n B -.x.- C'
  async function repair(code) {
    let fixed
    await assert.rejects(mermaid.parse(code), error => {
      fixed = repairCrossEdge(code, error)
      return /Parse error/.test(error.message)
    })
    return fixed
  }
  const first = await repair(validateDiagram(source))
  assert.equal(first, 'flowchart TD\n A -.-x B\n B -.x.- C')
  const fixed = await repair(first)
  assert.equal(fixed, 'flowchart TD\n A -.-x B\n B -.-x C')
  assert.ok(await mermaid.parse(fixed))
  assert.equal(repairCrossEdge(fixed), null)
})

test('only isolated flowchart edges are repaired; labels, comments and guards remain intact', () => {
  const labels = 'graph LR\n X[пример\n A -.x.- B\nконец]'
  const edge = '\n Y -.x.-|запрещён прямой импорт| Z;'
  const error = { hash: { token: 'LINK', loc: { first_line: 5, last_line: 5, last_column: 5 } } }
  assert.equal(repairCrossEdge(labels + edge, error), labels + edge.replace('-.x.-', '-.-x'))
  assert.equal(repairCrossEdge(labels + edge), null)
  assert.equal(repairCrossEdge(labels + edge.replace('Y', 'YYY'), error), null)
  assert.equal(repairCrossEdge(labels + '\n%% comment' + edge, error), null)
  assert.equal(repairCrossEdge(labels.replace('graph LR', 'sequenceDiagram') + edge, error), null)
  assert.equal(repairCrossEdge(labels + '\n A -.x.- B --> C', error), null)
  assert.throws(() => validateDiagram('graph TD' + edge + '\nclick A callback'))
})
