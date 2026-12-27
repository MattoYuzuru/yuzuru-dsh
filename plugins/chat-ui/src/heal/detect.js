export const CANONICAL_LANGS = new Set(['dsh-visual', 'dsh-chart', 'dsh-ui', 'a2ui', 'mermaid'])
export const WHITELIST_LANGS = new Set(['json', 'json5', 'jsonc', 'text', 'txt', 'plain', 'md', 'markdown'])
export const TEXT_LIKE_LANGS = new Set(['json5', 'jsonc', 'text', 'txt', 'plain', 'md', 'markdown'])
export const EXCLUDED_SLOT_LANGS = new Set(['diff', 'math', 'patch'])

export const KIND_FOR_LANG = Object.freeze({
  'dsh-visual': 'visual',
  'dsh-chart': 'chart',
  'dsh-ui': 'widget',
  a2ui: 'a2ui',
  mermaid: 'mermaid',
})

export const LANG_FOR_KIND = Object.freeze({
  visual: 'dsh-visual',
  chart: 'dsh-chart',
  widget: 'dsh-ui',
  a2ui: 'a2ui',
  mermaid: 'mermaid',
})

export const VISUAL_BLOCK_TYPES = new Set([
  'heading', 'text', 'note', 'divider', 'card', 'callout', 'grid', 'metrics',
  'process', 'bars', 'segments', 'table', 'quote', 'checklist', 'vote', 'svg',
])

const ALIAS_MAP = Object.freeze({
  dshvisual: 'dsh-visual',
  dshchart: 'dsh-chart',
  dshui: 'dsh-ui',
  'dsh-visuals': 'dsh-visual',
  'dsh-charts': 'dsh-chart',
  mermaidjs: 'mermaid',
  'mermaid-js': 'mermaid',
  mmd: 'mermaid',
})

const RE_VISUAL_V = /(?:^|[{,\s])(["']?)v\1\s*:\s*["']?1\b/
const RE_VISUAL_BLOCKS = /["']blocks["']\s*:\s*\[/
const RE_VISUAL_TYPE = new RegExp(
  `["']type["']\\s*:\\s*["'](?:${[...VISUAL_BLOCK_TYPES].join('|')})["']`,
)
const RE_CHART_LABELS = /["']labels["']\s*:\s*\[/
const RE_CHART_SERIES = /["']series["']\s*:\s*[\[{]/
const RE_CHART_STRONG = /["']name["']\s*:[\s\S]*["']data["']\s*:|["']data["']\s*:[\s\S]*["']name["']\s*:/
const RE_WIDGET_STRONG = /["']template["']\s*:\s*["'](?:mortgage|calculator|compare|seats)["']/
const RE_A2UI_STRONG = /["'](?:createSurface|surfaceUpdate)["']\s*:\s*\{/

export function extractBaseLangToken(language) {
  const match = /^[\w-]+/.exec(String(language ?? '').trim().toLowerCase())
  return match ? match[0] : ''
}

export function normalizeLangAlias(language) {
  const token = extractBaseLangToken(language)
  if (!token) return ''
  const dashed = token.replace(/[^a-z0-9-]/g, '-')
  return ALIAS_MAP[dashed] ?? dashed
}

export function detectKind(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { kind: null, strength: 'none' }
  }
  const t = text.length > 65536 ? text.slice(0, 65536) : text

  if (RE_A2UI_STRONG.test(t)) {
    return { kind: 'a2ui', strength: 'strong' }
  }
  if (RE_WIDGET_STRONG.test(t)) {
    return { kind: 'widget', strength: 'strong' }
  }
  if (RE_VISUAL_V.test(t) && RE_VISUAL_BLOCKS.test(t)) {
    return { kind: 'visual', strength: RE_VISUAL_TYPE.test(t) ? 'strong' : 'weak' }
  }
  if (RE_CHART_LABELS.test(t) && RE_CHART_SERIES.test(t)) {
    return { kind: 'chart', strength: RE_CHART_STRONG.test(t) ? 'strong' : 'weak' }
  }
  return { kind: null, strength: 'none' }
}
