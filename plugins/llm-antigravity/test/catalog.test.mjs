import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  FALLBACK_LISTING,
  PROVIDER,
  buildCatalog,
  findModel,
  groupListing,
  parseListing,
  toModelInfo,
  variantId,
} from '../catalog.js'

const listing = parseListing([
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
].join('\n'))

test('parseListing skips the progress line and keeps id/name pairs', () => {
  assert.deepEqual(listing.slice(0, 2), [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  ])
  assert.equal(listing.length, 5)
})

test('groupListing merges effort variants into one model and keeps Orchestrator first', () => {
  const models = groupListing(listing)
  assert.deepEqual(models.map(model => model.id), ['gemini-pro-orchestrator', 'gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5'])
  const neon = models[1]
  assert.equal(neon.name, 'Gemini 4 Neon')
  assert.equal(neon.provider, PROVIDER)
  assert.deepEqual(neon.variants, { high: 'gemini-4-neon-high', low: 'gemini-4-neon-low' })
  assert.deepEqual(neon.reasoning.efforts, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }])
  assert.equal(neon.reasoning.defaultEffort, 'high')
  assert.equal(models[0].reasoning, undefined)
  assert.equal(models[0].name, 'Orchestrator (Carbon)')
})

test('groupListing can drop Claude agents', () => {
  const models = groupListing(listing, { includeClaude: false })
  assert.equal(models.some(model => model.id.startsWith('claude')), false)
})

test('variantId maps efforts to exact ids and refuses unknown levels', () => {
  const catalog = buildCatalog(FALLBACK_LISTING)
  const hydrogen = findModel(catalog, 'gemini-4-hydrogen')
  assert.equal(variantId(hydrogen), 'gemini-4-hydrogen-high')
  assert.equal(variantId(hydrogen, 'xhigh'), 'gemini-4-hydrogen-xhigh')
  assert.equal(variantId(hydrogen, 'XHIGH'), 'gemini-4-hydrogen-xhigh')
  assert.throws(() => variantId(hydrogen, 'ultra'), /no reasoning level "ultra"/)
  const orchestrator = findModel(catalog, 'gemini-pro-orchestrator')
  assert.equal(variantId(orchestrator), 'gemini-pro-orchestrator')
  assert.equal(findModel(catalog, 'nope'), undefined)
})

test('toModelInfo hides variant ids and effort internals', () => {
  const catalog = buildCatalog(FALLBACK_LISTING)
  const info = toModelInfo(catalog.models[0])
  assert.equal(info.variants, undefined)
  assert.equal(info.efforts, undefined)
  assert.deepEqual(Object.keys(info).sort(), ['badge', 'description', 'id', 'inputModalities', 'name', 'provider', 'reasoning'])
})
