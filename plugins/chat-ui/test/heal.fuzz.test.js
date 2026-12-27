import assert from 'node:assert/strict'
import test from 'node:test'
import { clearHealCache, heal } from '../src/heal/index.js'
import { examples } from '../gallery/examples.js'

const STATUSES = new Set(['clean', 'repaired', 'partial', 'degraded', 'unrelated'])

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function mutate(source, rng) {
  const op = Math.floor(rng() * 12)
  switch (op) {
    case 0: return source.slice(0, Math.max(4, Math.floor(source.length * (0.25 + rng() * 0.65)))) // truncation
    case 1: return source.replace(/"/, '') // missing quote
    case 2: return source.replace('}', ']') // } -> ]
    case 3: return source.replace(']', '}') // ] -> }
    case 4: return source.replace('},', '}]},') // premature root close
    case 5: return source.replaceAll(',', ',,') // double comma
    case 6: return source.replace('{', '{"__proto__":1,') // poison key
    case 7: return source.replaceAll('"', '”').replace('”v”', '“v”') // smart quotes
    case 8: return source.replace(/:\s*\d+/, ':NaN') // NaN
    case 9: return `// header\n/* block */\n${source}\nDone!` // comments + prose
    case 10: return `\uFEFF${source.replaceAll('\n', '\r\n')}` // BOM + CRLF
    default: return source.replace('}', ')') // invalid closer
  }
}

test('heal fuzz: 200 seeded mutations across fixtures never throw and always return valid status', () => {
  clearHealCache()
  const rng = makeRng(0x5eed2026)
  const candidates = examples.filter(e => e.lang !== 'mermaid')

  for (let iter = 0; iter < 200; iter++) {
    const pick = candidates[iter % candidates.length]
    const mutated = mutate(pick.source, rng)
    const res = heal(pick.lang, mutated)
    assert.ok(STATUSES.has(res.status), `unexpected status ${res.status} on iter ${iter}`)
    assert.ok(Array.isArray(res.repairs))
    // Determinism check on same input
    const again = heal(pick.lang, mutated)
    assert.deepEqual(res, again)
  }
})

test('heal fuzz: random garbage and huge brace runs never throw', () => {
  const rng = makeRng(0xdeadbeef)
  const corpus = [
    '{'.repeat(65000),
    '}'.repeat(4000),
    '[]{}":,'.repeat(500),
    '',
    'just random markdown\nwith no json',
    ...Array.from({ length: 40 }, () => {
      const len = Math.floor(rng() * 600)
      let s = ''
      const chars = '{}[],:"\'\n\\ \tabc123truefalse'
      for (let i = 0; i < len; i++) s += chars[Math.floor(rng() * chars.length)]
      return s
    }),
  ]
  for (const garbage of corpus) {
    for (const lang of ['dsh-visual', 'dsh-chart', 'dsh-ui', 'a2ui', 'mermaid', 'json']) {
      const res = heal(lang, garbage)
      assert.ok(STATUSES.has(res.status))
    }
  }
})
