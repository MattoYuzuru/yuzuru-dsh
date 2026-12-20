/**
 * Model catalog of the Antigravity route.
 *
 * Antigravity lists every reasoning level as its own model id
 * (`gemini-4-hydrogen-high`, `gemini-4-carbon-low`, ...). The harness picker
 * models reasoning as one selectable level per model, so one Antigravity base
 * id becomes one catalog model whose efforts select the exact variant sent on
 * `session/set_model`. Ids without an effort suffix (Orchestrator, Claude
 * agents without a level) stay standalone models.
 *
 * Pure functions only: no I/O, no harness imports, so `node --test` covers them.
 */

export const PROVIDER = 'antigravity'
export const PROVIDER_NAME = 'Google Antigravity'
/** Antigravity's own context budget, as its `usage_update` reports it. */
export const CONTEXT_WINDOW = 1_048_576
export const DEFAULT_MAX_TOKENS = 65_536

/** Effort levels from least to greatest, and their picker names. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
/** Variant a request uses when the caller names no effort. */
export const DEFAULT_EFFORT = 'high'

const SUFFIX_ID = new RegExp(`^(.*)-(${EFFORTS.join('|')})$`, 'i')
const SUFFIX_NAME = new RegExp(`^(.*)\\s*\\((${EFFORTS.join('|')})\\)$`, 'i')

/** Badge shown in the composer seat: this route runs an agent, not a bare model. */
export const AGENT_BADGE = { text: { en: 'agent', ru: 'агент' }, tone: 'neutral' }

/** Listing captured from `agy models` (Antigravity CLI 1.5.25) on 2026-12-05. */
export const FALLBACK_LISTING = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
]

/**
 * Parse the tab-separated `agy models` listing.
 * @param {string} text - raw stdout; a leading "Fetching available models..." line is ignored.
 * @returns {{ modelId: string, name: string }[]} entries in listing order.
 */
export function parseListing(text) {
  const entries = []
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || /\.\.\.$/.test(trimmed)) continue
    const match = /^(\S+)\s+(.+)$/.exec(trimmed)
    entries.push(match === null ? { modelId: trimmed, name: trimmed } : { modelId: match[1], name: match[2].trim() })
  }
  return entries
}

/**
 * Group an Antigravity listing into catalog models.
 * @param {ReadonlyArray<{ modelId: string, name?: string } | readonly [string, string?]>} listing - exact Antigravity ids.
 * @param {{ includeClaude?: boolean }} [options] - `includeClaude` (default true) keeps Claude agents.
 * @returns {CatalogModel[]} Orchestrator agents first, then Gemini, then Claude, each in listing order.
 */
export function groupListing(listing, options = {}) {
  const includeClaude = options.includeClaude !== false
  /** @type {Map<string, any>} */
  const groups = new Map()
  const standalone = []
  let order = 0
  for (const raw of listing) {
    const [rawId, rawName] = Array.isArray(raw) ? raw : [raw?.modelId, raw?.name]
    const modelId = String(rawId ?? '').trim()
    if (modelId === '') continue
    const name = String(rawName ?? '').trim() || modelId
    if (!includeClaude && isClaude(modelId)) continue
    const idMatch = SUFFIX_ID.exec(modelId)
    const nameMatch = SUFFIX_NAME.exec(name)
    if (idMatch === null) {
      standalone.push({ baseId: modelId, name, variants: {}, order: order++ })
      continue
    }
    const baseId = idMatch[1]
    const effort = idMatch[2].toLowerCase()
    const group = groups.get(baseId) ?? { baseId, name: nameMatch === null ? name : nameMatch[1].trim(), variants: {}, order: order++ }
    group.variants[effort] = modelId
    groups.set(baseId, group)
  }
  return [...standalone, ...groups.values()]
    .sort((a, b) => familyRank(a.baseId) - familyRank(b.baseId) || primaryRank(a.baseId) - primaryRank(b.baseId) || a.order - b.order)
    .map(toCatalogModel)
}

/** The catalog of one live listing; `models` is what `listModels` advertises. */
export function buildCatalog(listing, options) {
  const models = groupListing(listing, options)
  return { models, byId: new Map(models.map(model => [model.id, model])) }
}

/** Public `LlmModelInfo` shape: internal variant ids stay inside the adapter. */
export function toModelInfo(model) {
  const { variants, efforts, ...info } = model
  return info
}

/** Find a catalog model by the harness model id; undefined when the catalog does not describe it. */
export function findModel(catalog, modelId) {
  return catalog.byId.get(modelId)
}

/**
 * The exact Antigravity id a request sends.
 * @param {CatalogModel} model - catalog entry.
 * @param {string | undefined} effort - requested reasoning effort, if any.
 * @returns {string} the variant id.
 * @throws {Error} when the effort is not one of the model's levels.
 */
export function variantId(model, effort) {
  const levels = EFFORTS.filter(level => model.variants[level] !== undefined)
  if (levels.length === 0) return model.id
  const requested = effort === undefined ? model.reasoning?.defaultEffort : String(effort)
  const chosen = String(requested).toLowerCase()
  const variant = model.variants[chosen]
  if (variant === undefined) {
    throw new Error(`Antigravity model "${model.id}" has no reasoning level "${requested}"; choose one of: ${levels.join(', ')}`)
  }
  return variant
}

function toCatalogModel(entry) {
  const levels = EFFORTS.filter(level => entry.variants[level] !== undefined)
  const efforts = levels.map(id => ({ id, name: EFFORT_NAMES[id] }))
  const reasoning = levels.length === 0 ? undefined : {
    efforts,
    defaultEffort: levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : levels[levels.length - 1],
  }
  return {
    provider: PROVIDER,
    id: entry.baseId,
    name: entry.name,
    description: levels.length === 0
      ? 'Antigravity agent working directly in the session workspace'
      : 'Antigravity agent; the reasoning effort selects the Antigravity variant',
    inputModalities: ['text', 'image'],
    badge: AGENT_BADGE,
    variants: entry.variants,
    efforts,
    reasoning,
  }
}

function isClaude(id) {
  return id.startsWith('claude')
}

function familyRank(id) {
  if (id.includes('orchestrator')) return 0
  if (isClaude(id)) return 2
  return 1
}

/** Within the Orchestrator family the unsuffixed default agent leads. */
function primaryRank(id) {
  return id === 'gemini-pro-orchestrator' ? 0 : 1
}
