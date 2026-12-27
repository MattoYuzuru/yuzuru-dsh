import { sanitizeSvgAttributes, validateBlock, validateVisual } from '../visual.js'
import { validateChart } from '../chart.js'
import { validateWidget } from '../widgets.js'
import { validateA2UI } from '../a2ui.js'
import { validateDiagram } from '../diagram.js'
import { parseData } from '../state.js'
import { VISUAL_BLOCK_TYPES } from './detect.js'

const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g
const VALID_TONES = ['blue', 'purple', 'green', 'amber', 'rose', 'slate', 'plain']
const VALID_ICONS = ['target', 'loop', 'users', 'flag', 'bulb', 'check', 'clock', 'chart', 'shield', 'layers', 'spark', 'arrow']
const BLOCK_ORDER = [
  'heading', 'text', 'note', 'divider', 'card', 'callout', 'grid', 'metrics',
  'process', 'bars', 'segments', 'table', 'quote', 'checklist', 'vote', 'svg',
]
const TYPE_ALIASES = Object.freeze({
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  header: 'heading',
  title: 'heading',
  p: 'text',
  paragraph: 'text',
  bullets: 'text',
  list: 'text',
  summary: 'text',
  kpi: 'metrics',
  stats: 'metrics',
  metric: 'metrics',
  steps: 'process',
  timeline: 'process',
  flow: 'process',
  progress: 'bars',
  bar: 'bars',
  segment: 'segments',
  columns: 'grid',
  cols: 'grid',
  alert: 'callout',
  info: 'callout',
  warning: 'callout',
  blockquote: 'quote',
  todo: 'checklist',
  tasks: 'checklist',
  poll: 'vote',
  hr: 'divider',
  separator: 'divider',
})
const TONE_ALIASES = Object.freeze({
  red: 'rose',
  danger: 'rose',
  error: 'rose',
  pink: 'rose',
  info: 'blue',
  primary: 'blue',
  cyan: 'blue',
  warning: 'amber',
  warn: 'amber',
  yellow: 'amber',
  orange: 'amber',
  success: 'green',
  ok: 'green',
  emerald: 'green',
  gray: 'slate',
  grey: 'slate',
  neutral: 'slate',
  light: 'plain',
  none: 'plain',
  default: 'plain',
  violet: 'purple',
  indigo: 'purple',
})
const ICON_ALIASES = Object.freeze({
  goal: 'target',
  aim: 'target',
  refresh: 'loop',
  cycle: 'loop',
  people: 'users',
  team: 'users',
  user: 'users',
  milestone: 'flag',
  idea: 'bulb',
  tip: 'bulb',
  lightbulb: 'bulb',
  done: 'check',
  tick: 'check',
  time: 'clock',
  timer: 'clock',
  graph: 'chart',
  analytics: 'chart',
  security: 'shield',
  lock: 'shield',
  stack: 'layers',
  star: 'spark',
  sparkles: 'spark',
  next: 'arrow',
  right: 'arrow',
})

const CHART_TYPE_ALIASES = Object.freeze({
  column: 'bar',
  columns: 'bar',
  hbar: 'bar',
  bars: 'bar',
  donut: 'pie',
  doughnut: 'pie',
  ring: 'pie',
  linechart: 'line',
  lines: 'line',
  areas: 'area',
  scatters: 'scatter',
  heat: 'heatmap',
})
const CHART_ROOT_KEYS = new Set(['type', 'title', 'labels', 'series', 'unit', 'source', 'stacked', 'horizontal', 'smooth'])
const CHART_TYPES = new Set(['line', 'area', 'bar', 'pie', 'scatter', 'heatmap'])

const WIDGET_TEMPLATE_ALIASES = Object.freeze({
  loan: 'mortgage',
  'mortgage-calc': 'mortgage',
  calc: 'calculator',
  'compare-table': 'compare',
  seating: 'seats',
})

function addCode(codes, code) {
  if (!codes.includes(code)) codes.push(code)
}

function isPlainRecord(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

function stripUnsafe(s, codes) {
  const cleaned = s.replace(UNSAFE_CHARS, '')
  if (cleaned !== s) addCode(codes, 'text_coerced')
  return cleaned
}

function truncateText(s, limit, codes) {
  if (s.length <= limit) return s
  addCode(codes, 'text_truncated')
  const slice = s.slice(0, Math.max(1, limit - 1))
  const ws = slice.lastIndexOf(' ')
  const cut = ws > limit * 0.5 ? slice.slice(0, ws) : slice
  return `${cut.trimEnd()}…`
}

function coerceString(val, limit, codes, fallback = '') {
  if (typeof val === 'number' || typeof val === 'boolean') {
    addCode(codes, 'text_coerced')
    val = String(val)
  } else if (typeof val !== 'string') {
    if (fallback) addCode(codes, 'missing_filled')
    return fallback
  }
  const clean = stripUnsafe(val, codes)
  if (!clean.trim()) {
    if (fallback) addCode(codes, 'missing_filled')
    return fallback
  }
  return truncateText(clean, limit, codes)
}

function coerceOptionalText(obj, key, limit, codes) {
  if (obj[key] === undefined || obj[key] === null) return
  if (typeof obj[key] === 'number' || typeof obj[key] === 'boolean') {
    addCode(codes, 'text_coerced')
    obj[key] = String(obj[key])
  }
  if (typeof obj[key] !== 'string') {
    delete obj[key]
    addCode(codes, 'unknown_key_dropped')
    return
  }
  const clean = stripUnsafe(obj[key], codes)
  if (!clean.trim()) {
    delete obj[key]
    return
  }
  obj[key] = truncateText(clean, limit, codes)
}

export function coerceNumber(raw, codes, { allowNull = false, fallback = null } = {}) {
  if (typeof raw === 'number') {
    if (Number.isFinite(raw)) return raw
    if (codes) addCode(codes, 'number_coerced')
    return allowNull ? null : fallback
  }
  if (typeof raw === 'string') {
    let s = raw.trim().replace(/\u00a0/g, ' ').replace(/%/g, '').trim()
    // Remove whitespace between digits ("1 200")
    s = s.replace(/(?<=\d)\s+(?=\d{3}\b)/g, '')
    // Disambiguate thousands ',' vs decimal ','
    if (s.includes('.') && s.includes(',')) {
      const lastComma = s.lastIndexOf(',')
      const lastDot = s.lastIndexOf('.')
      if (lastComma > lastDot) {
        s = s.replaceAll('.', '').replace(',', '.')
      } else {
        s = s.replaceAll(',', '')
      }
    } else if (/^-?\d{1,3}(?:,\d{3})+$/.test(s)) {
      s = s.replaceAll(',', '')
    } else if (s.includes(',')) {
      s = s.replace(',', '.')
    }
    const num = Number(s)
    if (s !== '' && Number.isFinite(num)) {
      if (codes) addCode(codes, 'number_coerced')
      return num
    }
  }
  if (codes) addCode(codes, 'number_coerced')
  return allowNull ? null : fallback
}

function levenshtein1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 99
  if (a === b) return 0
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    edits++
    if (edits > 1) return 2
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else { i++; j++ }
  }
  if (i < a.length || j < b.length) edits++
  return edits
}

function coerceTone(raw, codes, allowPlain = true) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    addCode(codes, 'enum_coerced')
    return undefined
  }
  const low = raw.trim().toLowerCase()
  const allowed = allowPlain ? VALID_TONES : VALID_TONES.filter(t => t !== 'plain')
  if (allowed.includes(low)) {
    if (low !== raw) addCode(codes, 'enum_coerced')
    return low
  }
  const alias = TONE_ALIASES[low]
  if (alias && allowed.includes(alias)) {
    addCode(codes, 'enum_coerced')
    return alias
  }
  addCode(codes, 'enum_coerced')
  return undefined
}

function coerceIcon(raw, codes) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    addCode(codes, 'enum_coerced')
    return undefined
  }
  const low = raw.trim().toLowerCase().replace(/s$/, '')
  if (VALID_ICONS.includes(raw.trim().toLowerCase())) {
    const exact = raw.trim().toLowerCase()
    if (exact !== raw) addCode(codes, 'enum_coerced')
    return exact
  }
  if (VALID_ICONS.includes(low)) {
    addCode(codes, 'enum_coerced')
    return low
  }
  const alias = ICON_ALIASES[raw.trim().toLowerCase()] ?? ICON_ALIASES[low]
  if (alias) {
    addCode(codes, 'enum_coerced')
    return alias
  }
  addCode(codes, 'enum_coerced')
  return undefined
}

function coerceBlockType(raw, block, codes) {
  if (typeof raw !== 'string') return null
  const low = raw.trim().toLowerCase()
  if (VISUAL_BLOCK_TYPES.has(low)) {
    if (low !== raw) addCode(codes, 'enum_coerced')
    return low
  }
  const singular = low.endsWith('s') && low.length > 4 && VISUAL_BLOCK_TYPES.has(low.slice(0, -1))
    ? low.slice(0, -1)
    : null
  if (singular) {
    addCode(codes, 'enum_coerced')
    return singular
  }
  const alias = TYPE_ALIASES[low]
  if (alias) {
    addCode(codes, 'enum_coerced')
    return alias
  }
  if (low.length >= 4) {
    const hasItems = Array.isArray(block.items)
    const hasChildren = Array.isArray(block.children)
    const hasCols = Array.isArray(block.columns)
    for (const candidate of BLOCK_ORDER) {
      if (levenshtein1(low, candidate) <= 1) {
        if ((hasItems && ['metrics', 'process', 'bars', 'segments', 'checklist'].includes(candidate))
          || (hasChildren && ['card', 'grid'].includes(candidate))
          || (hasCols && candidate === 'table')
          || (!hasItems && !hasChildren && !hasCols)) {
          addCode(codes, 'enum_coerced')
          return candidate
        }
      }
    }
  }
  return null
}

function chunkArray(arr, size) {
  const chunks = []
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size))
  return chunks
}

export function repairShape(value, kind, codes = []) {
  let current = value
  if (typeof current === 'string') {
    const trimmed = current.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        current = parseData(trimmed)
        addCode(codes, 'string_unwrapped')
      } catch {
        return value
      }
    }
  }
  if (Array.isArray(current)) {
    if (kind === 'chart') {
      const first = current.find(item => isPlainRecord(item))
      if (first) {
        addCode(codes, 'root_unwrapped')
        current = { ...first }
      }
    } else if (kind === 'visual') {
      const blocks = current.filter(item => isPlainRecord(item) && typeof item.type === 'string')
      if (blocks.length > 0) {
        addCode(codes, 'root_unwrapped')
        current = { v: 1, blocks }
      }
    }
  }
  if (kind === 'visual' && isPlainRecord(current) && current.v !== 1 && Array.isArray(current.blocks)) {
    current = { ...current, v: 1 }
    addCode(codes, 'missing_filled')
  }
  return current
}

export function coerceVisualBlock(rawBlock, depth, codes, budget = { count: 0 }) {
  if (!isPlainRecord(rawBlock)) {
    addCode(codes, 'block_dropped')
    return []
  }
  if (depth > 6) {
    addCode(codes, 'block_dropped')
    return []
  }

  const block = { ...rawBlock }
  const resolvedType = coerceBlockType(block.type, block, codes)
  if (!resolvedType) {
    const fallbackText = typeof block.text === 'string' && block.text.trim()
      ? block.text
      : (typeof block.title === 'string' && block.title.trim() ? block.title : '')
    if (fallbackText) {
      addCode(codes, 'block_downgraded')
      return [{ type: 'text', text: coerceString(fallbackText, 4000, codes) }]
    }
    addCode(codes, 'block_dropped')
    return []
  }
  block.type = resolvedType

  switch (resolvedType) {
    case 'heading': {
      const t = coerceString(block.text ?? block.title, 240, codes)
      if (!t) { addCode(codes, 'block_dropped'); return [] }
      const out = { type: 'heading', text: t }
      if (block.level !== undefined) {
        const lvl = coerceNumber(block.level, codes, { fallback: 2 })
        out.level = lvl === 3 ? 3 : 2
        if (lvl !== block.level && lvl !== 3 && lvl !== 2) addCode(codes, 'enum_coerced')
      }
      return [out]
    }
    case 'text': {
      const rawText = Array.isArray(block.items)
        ? block.items.map(it => (typeof it === 'string' ? `- ${it}` : it?.text ? `- ${it.text}` : '')).filter(Boolean).join('\n')
        : (block.text ?? block.content ?? block.body ?? block.title)
      const t = coerceString(rawText, 4000, codes)
      if (!t) { addCode(codes, 'block_dropped'); return [] }
      return [{ type: 'text', text: t }]
    }
    case 'note': {
      const t = coerceString(block.text ?? block.title, 2000, codes)
      if (!t) { addCode(codes, 'block_dropped'); return [] }
      return [{ type: 'note', text: t }]
    }
    case 'divider':
      return [{ type: 'divider' }]
    case 'quote': {
      const t = coerceString(block.text, 1500, codes)
      if (!t) { addCode(codes, 'block_dropped'); return [] }
      const out = { type: 'quote', text: t }
      if (block.by !== undefined) {
        out.by = block.by
        coerceOptionalText(out, 'by', 120, codes)
      }
      const tn = coerceTone(block.tone, codes, false)
      if (tn) out.tone = tn
      return [out]
    }
    case 'callout': {
      const t = coerceString(block.text ?? block.title, 2000, codes)
      if (!t) { addCode(codes, 'block_dropped'); return [] }
      const out = { type: 'callout', text: t }
      if (block.title !== undefined && block.text !== undefined) {
        out.title = block.title
        coerceOptionalText(out, 'title', 200, codes)
      }
      const tn = coerceTone(block.tone, codes, false)
      if (tn) out.tone = tn
      const ic = coerceIcon(block.icon, codes)
      if (ic) out.icon = ic
      return [out]
    }
    case 'card': {
      const out = { type: 'card' }
      if (block.title !== undefined) {
        out.title = block.title
        coerceOptionalText(out, 'title', 240, codes)
      }
      if (block.text !== undefined) {
        out.text = block.text
        coerceOptionalText(out, 'text', 4000, codes)
      }
      const tn = coerceTone(block.tone, codes, true)
      if (tn) out.tone = tn
      const ic = coerceIcon(block.icon, codes)
      if (ic) out.icon = ic
      if (Array.isArray(block.children)) {
        const coercedChildren = block.children.flatMap(ch => coerceVisualBlock(ch, depth + 1, codes, budget))
        if (coercedChildren.length > 0) {
          if (coercedChildren.length > 12) {
            addCode(codes, 'list_split')
            const parts = chunkArray(coercedChildren, 12)
            return parts.map((chunk, idx) => ({
              ...out,
              ...(idx > 0 && out.title ? { title: `${out.title} (${idx + 1})` } : {}),
              children: chunk,
            }))
          }
          out.children = coercedChildren
        }
      }
      if (!out.title && !out.text && !out.children) {
        addCode(codes, 'block_dropped')
        return []
      }
      return [out]
    }
    case 'grid': {
      const rawChildren = Array.isArray(block.children) ? block.children : []
      const coerced = rawChildren.flatMap(ch => coerceVisualBlock(ch, depth + 1, codes, budget))
      if (coerced.length === 0) { addCode(codes, 'block_dropped'); return [] }
      if (coerced.length === 1) {
        addCode(codes, 'block_downgraded')
        return coerced
      }
      let cols = coerceNumber(block.columns ?? 2, codes, { fallback: 2 })
      cols = Math.max(2, Math.min(4, Math.round(cols)))
      if (block.columns !== undefined && cols !== block.columns) addCode(codes, 'number_coerced')
      if (coerced.length > 12) {
        addCode(codes, 'list_split')
        return chunkArray(coerced, 12).flatMap(chunk =>
          chunk.length >= 2 ? [{ type: 'grid', columns: Math.min(cols, chunk.length), children: chunk }] : chunk,
        )
      }
      return [{ type: 'grid', columns: cols, children: coerced }]
    }
    case 'metrics': {
      const items = Array.isArray(block.items) ? block.items : []
      const clean = []
      for (const it of items) {
        if (!isPlainRecord(it)) { addCode(codes, 'item_dropped'); continue }
        const label = coerceString(it.label ?? it.title, 120, codes)
        let val = it.value
        if (typeof val !== 'string' && typeof val !== 'number') {
          addCode(codes, 'item_dropped')
          continue
        }
        val = typeof val === 'number'
          ? (Number.isFinite(val) ? val : 0)
          : coerceString(val, 40, codes)
        if (!label || val === '') { addCode(codes, 'item_dropped'); continue }
        const next = { label, value: val }
        if (it.unit !== undefined) { next.unit = it.unit; coerceOptionalText(next, 'unit', 24, codes) }
        if (it.caption !== undefined) { next.caption = it.caption; coerceOptionalText(next, 'caption', 160, codes) }
        const tn = coerceTone(it.tone, codes, false)
        if (tn) next.tone = tn
        clean.push(next)
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      let cols
      if (block.columns !== undefined) {
        cols = Math.max(1, Math.min(4, Math.round(coerceNumber(block.columns, codes, { fallback: 2 }))))
      }
      if (clean.length > 6) {
        addCode(codes, 'list_split')
        return chunkArray(clean, 6).map(chunk => ({ type: 'metrics', ...(cols ? { columns: cols } : {}), items: chunk }))
      }
      return [{ type: 'metrics', ...(cols ? { columns: cols } : {}), items: clean }]
    }
    case 'process': {
      const items = Array.isArray(block.items) ? block.items : []
      const clean = []
      for (const it of items) {
        if (!isPlainRecord(it)) { addCode(codes, 'item_dropped'); continue }
        const title = coerceString(it.title ?? it.label ?? it.text, 160, codes)
        if (!title) { addCode(codes, 'item_dropped'); continue }
        const next = { title }
        if (it.text !== undefined) { next.text = it.text; coerceOptionalText(next, 'text', 1000, codes) }
        if (it.label !== undefined) { next.label = it.label; coerceOptionalText(next, 'label', 80, codes) }
        const tn = coerceTone(it.tone, codes, false)
        if (tn) next.tone = tn
        const ic = coerceIcon(it.icon, codes)
        if (ic) next.icon = ic
        clean.push(next)
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      if (clean.length === 1) {
        addCode(codes, 'block_downgraded')
        const only = clean[0]
        return [{ type: 'text', text: only.text ? `**${only.title}** — ${only.text}` : `**${only.title}**` }]
      }
      const numbered = typeof block.numbered === 'boolean' ? block.numbered : undefined
      if (clean.length > 12) {
        addCode(codes, 'list_split')
        return chunkArray(clean, 12).flatMap(chunk =>
          chunk.length >= 2
            ? [{ type: 'process', ...(numbered !== undefined ? { numbered } : {}), items: chunk }]
            : [{ type: 'text', text: `**${chunk[0].title}**${chunk[0].text ? ` — ${chunk[0].text}` : ''}` }],
        )
      }
      return [{ type: 'process', ...(numbered !== undefined ? { numbered } : {}), items: clean }]
    }
    case 'bars': {
      const items = Array.isArray(block.items) ? block.items : []
      const clean = []
      let top = 0
      for (const it of items) {
        if (!isPlainRecord(it)) { addCode(codes, 'item_dropped'); continue }
        const label = coerceString(it.label ?? it.title, 160, codes)
        const val = coerceNumber(it.value, codes, { fallback: null })
        if (!label || val === null || val < 0 || val > 1e15) {
          addCode(codes, 'item_dropped')
          continue
        }
        top = Math.max(top, val)
        const next = { label, value: val }
        if (it.display !== undefined) { next.display = it.display; coerceOptionalText(next, 'display', 80, codes) }
        const tn = coerceTone(it.tone, codes, false)
        if (tn) next.tone = tn
        clean.push(next)
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      if (top <= 0) {
        addCode(codes, 'block_downgraded')
        return [{ type: 'text', text: clean.map(i => `• ${i.label}: ${i.display ?? i.value}`).join('\n') }]
      }
      if (clean.length > 12) {
        addCode(codes, 'list_split')
        const out = []
        const titleBase = block.title !== undefined ? coerceString(block.title, 180, codes) : undefined
        const captionText = block.caption !== undefined ? coerceString(block.caption, 300, codes) : undefined
        let maxVal
        if (block.max !== undefined) {
          const mx = coerceNumber(block.max, codes, { fallback: null })
          if (mx !== null && mx >= top) maxVal = mx
          else addCode(codes, 'unknown_key_dropped')
        }
        const chunks = chunkArray(clean, 12)
        for (let idx = 0; idx < chunks.length; idx++) {
          const item = { type: 'bars', items: chunks[idx] }
          if (titleBase) item.title = idx === 0 ? titleBase : `${titleBase} (${idx + 1})`
          if (captionText && idx === chunks.length - 1) item.caption = captionText
          item.max = maxVal ?? top
          out.push(item)
        }
        return out
      }
      const out = { type: 'bars', items: clean }
      if (block.title !== undefined) { out.title = block.title; coerceOptionalText(out, 'title', 200, codes) }
      if (block.caption !== undefined) { out.caption = block.caption; coerceOptionalText(out, 'caption', 300, codes) }
      if (block.max !== undefined) {
        const mx = coerceNumber(block.max, codes, { fallback: null })
        if (mx !== null && mx >= top) out.max = mx
        else addCode(codes, 'unknown_key_dropped')
      }
      return [out]
    }
    case 'segments': {
      const items = Array.isArray(block.items) ? block.items : []
      const clean = []
      let sum = 0
      for (const it of items) {
        if (!isPlainRecord(it)) { addCode(codes, 'item_dropped'); continue }
        const label = coerceString(it.label ?? it.title, 160, codes)
        const val = coerceNumber(it.value, codes, { fallback: null })
        if (!label || val === null || val < 0 || val > 1e15) {
          addCode(codes, 'item_dropped')
          continue
        }
        sum += val
        const next = { label, value: val }
        if (it.display !== undefined) { next.display = it.display; coerceOptionalText(next, 'display', 80, codes) }
        const tn = coerceTone(it.tone, codes, false)
        if (tn) next.tone = tn
        clean.push(next)
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      if (clean.length === 1 || sum <= 0) {
        addCode(codes, 'block_downgraded')
        return [{ type: 'text', text: clean.map(i => `• ${i.label}: ${i.display ?? i.value}`).join('\n') }]
      }
      if (clean.length > 10) {
        addCode(codes, 'segments_to_table')
        const colTitle = coerceString(block.title, 120, codes, 'Сегмент')
        return [{
          type: 'table',
          columns: [colTitle, 'Значение'],
          rows: clean.slice(0, 40).map(i => [i.label, i.display ?? String(i.value)]),
          ...(block.caption ? { caption: coerceString(block.caption, 300, codes) } : {}),
        }]
      }
      const out = { type: 'segments', items: clean }
      if (block.title !== undefined) { out.title = block.title; coerceOptionalText(out, 'title', 200, codes) }
      if (block.caption !== undefined) { out.caption = block.caption; coerceOptionalText(out, 'caption', 300, codes) }
      if (block.total !== undefined) {
        const tot = coerceNumber(block.total, codes, { fallback: null })
        if (tot !== null && tot >= sum) out.total = tot
        else addCode(codes, 'unknown_key_dropped')
      }
      return [out]
    }
    case 'table': {
      const rawCols = Array.isArray(block.columns) ? block.columns : []
      const cols = rawCols.map((c, idx) => coerceString(c, 120, codes, `Колонка ${idx + 1}`))
      const rawRows = Array.isArray(block.rows) ? block.rows : []
      if (cols.length === 0 || rawRows.length === 0) {
        addCode(codes, 'block_dropped')
        return []
      }
      const normalizedRows = []
      for (const r of rawRows) {
        if (!Array.isArray(r)) { addCode(codes, 'row_dropped'); continue }
        const row = []
        for (let ci = 0; ci < cols.length; ci++) {
          let cell = ci < r.length ? r[ci] : '—'
          if (cell !== undefined && cell !== null && typeof cell === 'object') {
            addCode(codes, 'text_coerced')
            cell = JSON.stringify(cell)
          }
          if (typeof cell === 'boolean') {
            addCode(codes, 'text_coerced')
            cell = String(cell)
          }
          if (typeof cell === 'number') {
            row.push(Number.isFinite(cell) ? cell : '—')
          } else if (typeof cell === 'string') {
            const clean = stripUnsafe(cell, codes)
            row.push(clean.trim() ? truncateText(clean, 240, codes) : '—')
          } else {
            row.push('—')
          }
        }
        if (r.length !== cols.length) addCode(codes, 'row_padded')
        normalizedRows.push(row)
      }
      if (normalizedRows.length === 0) { addCode(codes, 'block_dropped'); return [] }

      let cappedRows = normalizedRows
      let truncatedNote = null
      if (normalizedRows.length > 40) {
        addCode(codes, 'blocks_truncated')
        cappedRows = normalizedRows.slice(0, 40)
        truncatedNote = { type: 'note', text: `Показано 40 из ${normalizedRows.length} строк таблицы.` }
      }

      const outTables = []
      if (cols.length > 6) {
        addCode(codes, 'table_split')
        for (let start = 1; start < cols.length; start += 5) {
          const indices = [0]
          for (let j = start; j < Math.min(cols.length, start + 5); j++) indices.push(j)
          const tableObj = {
            type: 'table',
            columns: indices.map(i => cols[i]),
            rows: cappedRows.map(r => indices.map(i => r[i])),
          }
          if (block.caption !== undefined) {
            tableObj.caption = block.caption
            coerceOptionalText(tableObj, 'caption', 300, codes)
          }
          outTables.push(tableObj)
        }
      } else {
        const tableObj = { type: 'table', columns: cols, rows: cappedRows }
        if (block.caption !== undefined) {
          tableObj.caption = block.caption
          coerceOptionalText(tableObj, 'caption', 300, codes)
        }
        outTables.push(tableObj)
      }
      if (truncatedNote) outTables.push(truncatedNote)
      return outTables
    }
    case 'checklist': {
      const items = Array.isArray(block.items) ? block.items : []
      const clean = []
      for (const it of items) {
        if (typeof it === 'string') {
          const t = coerceString(it, 600, codes)
          if (t) clean.push(t)
          else addCode(codes, 'item_dropped')
        } else if (isPlainRecord(it)) {
          const t = coerceString(it.text ?? it.label ?? it.title, 600, codes)
          if (!t) { addCode(codes, 'item_dropped'); continue }
          const next = { text: t }
          if (it.done !== undefined) {
            if (typeof it.done === 'boolean') next.done = it.done
            else {
              addCode(codes, 'enum_coerced')
              next.done = it.done === 'true' || it.done === 1
            }
          }
          clean.push(next)
        } else {
          addCode(codes, 'item_dropped')
        }
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      const base = {}
      if (block.title !== undefined) { base.title = block.title; coerceOptionalText(base, 'title', 200, codes) }
      if (clean.length > 16) {
        addCode(codes, 'list_split')
        return chunkArray(clean, 16).map((chunk, idx) => ({
          type: 'checklist',
          ...(base.title ? { title: idx === 0 ? base.title : `${base.title} (${idx + 1})` } : {}),
          items: chunk,
        }))
      }
      return [{ type: 'checklist', ...base, items: clean }]
    }
    case 'vote': {
      const opts = Array.isArray(block.options) ? block.options : []
      const clean = []
      for (const op of opts) {
        if (typeof op === 'string') {
          const label = coerceString(op, 160, codes)
          if (label) clean.push({ label })
          else addCode(codes, 'item_dropped')
        } else if (isPlainRecord(op)) {
          const label = coerceString(op.label ?? op.title ?? op.text, 160, codes)
          if (!label) { addCode(codes, 'item_dropped'); continue }
          const next = { label }
          if (op.votes !== undefined) {
            const v = coerceNumber(op.votes, codes, { fallback: 0 })
            next.votes = Math.max(0, Math.min(100000, Math.round(v)))
          }
          const tn = coerceTone(op.tone, codes, false)
          if (tn) next.tone = tn
          clean.push(next)
        } else {
          addCode(codes, 'item_dropped')
        }
      }
      if (clean.length === 0) { addCode(codes, 'block_dropped'); return [] }
      if (clean.length === 1) {
        addCode(codes, 'block_downgraded')
        return [{ type: 'text', text: clean[0].label }]
      }
      const out = { type: 'vote', options: clean.slice(0, 8) }
      if (clean.length > 8) addCode(codes, 'item_dropped')
      if (block.title !== undefined) { out.title = block.title; coerceOptionalText(out, 'title', 200, codes) }
      if (block.caption !== undefined) { out.caption = block.caption; coerceOptionalText(out, 'caption', 300, codes) }
      if (block.maxVotes !== undefined) {
        const mv = coerceNumber(block.maxVotes, codes, { fallback: 3 })
        out.maxVotes = Math.max(1, Math.min(10, Math.round(mv)))
      }
      return [out]
    }
    case 'svg': {
      const label = coerceString(block.label, 240, codes, 'Иллюстрация')
      const sanitized = typeof block.svg === 'string' ? sanitizeSvgAttributes(block.svg) : null
      if (!sanitized) {
        addCode(codes, 'block_dropped')
        return []
      }
      if (sanitized.changed) addCode(codes, 'svg_sanitized')
      const out = { type: 'svg', label, svg: sanitized.svg }
      if (block.caption !== undefined) { out.caption = block.caption; coerceOptionalText(out, 'caption', 300, codes) }
      return [out]
    }
    default:
      addCode(codes, 'block_dropped')
      return []
  }
}

export function countVisualBlocks(blocks, depth = 0) {
  if (!Array.isArray(blocks) || depth > 6) return 0
  let total = 0
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    total += 1
    if (Array.isArray(b.children)) total += countVisualBlocks(b.children, depth + 1)
  }
  return total
}

export function coerceVisualPayload(raw, codes = []) {
  const shaped = repairShape(raw, 'visual', codes)
  if (!isPlainRecord(shaped)) return null
  const out = { v: 1 }
  if (shaped.title !== undefined) { out.title = shaped.title; coerceOptionalText(out, 'title', 180, codes) }
  if (shaped.subtitle !== undefined) { out.subtitle = shaped.subtitle; coerceOptionalText(out, 'subtitle', 600, codes) }
  if (shaped.footer !== undefined) { out.footer = shaped.footer; coerceOptionalText(out, 'footer', 600, codes) }
  for (const key of Object.keys(shaped)) {
    if (!['v', 'title', 'subtitle', 'footer', 'blocks'].includes(key)) {
      addCode(codes, 'unknown_key_dropped')
    }
  }
  const rawBlocks = Array.isArray(shaped.blocks) ? shaped.blocks : []
  const flatBlocks = []
  for (const b of rawBlocks) {
    flatBlocks.push(...coerceVisualBlock(b, 0, codes))
  }
  if (flatBlocks.length === 0) return null

  let finalBlocks = flatBlocks
  if (finalBlocks.length > 64) {
    addCode(codes, 'blocks_truncated')
    const kept = finalBlocks.slice(0, 63)
    kept.push({ type: 'note', text: `Показано 63 из ${finalBlocks.length} блоков.` })
    finalBlocks = kept
  }
  out.blocks = finalBlocks

  // Enforce 180 total block budget recursively before returning
  if (countVisualBlocks(out.blocks) > 180) {
    addCode(codes, 'blocks_truncated')
    // Trim deep children first, then top-level tail
    for (let maxD = 6; maxD >= 1 && countVisualBlocks(out.blocks) > 180; maxD--) {
      const trimDepth = (list, d) => {
        for (let i = list.length - 1; i >= 0 && countVisualBlocks(out.blocks) > 180; i--) {
          const item = list[i]
          if (Array.isArray(item.children)) {
            if (d + 1 >= maxD) {
              while (item.children.length > (item.type === 'grid' ? 2 : 1) && countVisualBlocks(out.blocks) > 180) {
                item.children.pop()
              }
            } else {
              trimDepth(item.children, d + 1)
            }
          }
        }
      }
      trimDepth(out.blocks, 0)
    }
    while (out.blocks.length > 1 && countVisualBlocks(out.blocks) > 180) {
      out.blocks.pop()
    }
  }

  try {
    validateVisual(out)
    return { targetKind: 'visual', value: out }
  } catch {
    return null
  }
}

export function coerceChartPayload(raw, codes = []) {
  const shaped = repairShape(raw, 'chart', codes)
  if (!isPlainRecord(shaped)) return null
  const out = {}
  for (const key of Object.keys(shaped)) {
    if (!CHART_ROOT_KEYS.has(key)) addCode(codes, 'unknown_key_dropped')
  }
  const rawType = typeof shaped.type === 'string' ? shaped.type.trim().toLowerCase() : ''
  out.type = CHART_TYPES.has(rawType) ? rawType : (CHART_TYPE_ALIASES[rawType] ?? 'bar')
  if (out.type !== shaped.type) addCode(codes, 'enum_coerced')

  out.title = coerceString(shaped.title, 180, codes, 'Диаграмма')

  const rawLabels = Array.isArray(shaped.labels) ? shaped.labels : []
  let labels = rawLabels.slice(0, 240).map((l, idx) => coerceString(l, 96, codes, String(idx + 1)))
  if (rawLabels.length > 240) addCode(codes, 'blocks_truncated')

  const rawSeries = Array.isArray(shaped.series)
    ? shaped.series
    : (isPlainRecord(shaped.series) ? [shaped.series] : [])
  if (isPlainRecord(shaped.series)) addCode(codes, 'shape_coerced')

  let maxSeries = Math.min(12, rawSeries.length)
  if (labels.length > 0 && labels.length * maxSeries > 2400) {
    const capLabels = Math.max(1, Math.floor(2400 / Math.max(1, maxSeries)))
    if (labels.length > capLabels) {
      labels = labels.slice(0, capLabels)
      addCode(codes, 'blocks_truncated')
    }
  }
  if (rawSeries.length > 12) addCode(codes, 'blocks_truncated')
  out.labels = labels

  const cleanSeries = []
  for (const s of rawSeries.slice(0, 12)) {
    if (!isPlainRecord(s)) { addCode(codes, 'item_dropped'); continue }
    const name = coerceString(s.name ?? 'Ряд', 72, codes, 'Ряд')
    const rawData = Array.isArray(s.data) ? s.data : []
    const aligned = []
    if (rawData.length !== labels.length) addCode(codes, 'series_aligned')
    for (let i = 0; i < labels.length; i++) {
      if (i >= rawData.length || rawData[i] === null || rawData[i] === undefined) {
        aligned.push(null)
        continue
      }
      let num = coerceNumber(rawData[i], codes, { allowNull: true })
      if (num !== null && (Math.abs(num) > 1e100 || (out.type === 'pie' && num < 0))) {
        addCode(codes, 'number_coerced')
        num = out.type === 'pie' && num < 0 ? 0 : null
      }
      aligned.push(num)
    }
    const hasVal = out.type === 'pie'
      ? aligned.some(v => typeof v === 'number' && v > 0)
      : aligned.some(v => typeof v === 'number')
    if (!hasVal) { addCode(codes, 'item_dropped'); continue }
    cleanSeries.push({ name, data: aligned })
  }

  if (cleanSeries.length === 0) {
    if (labels.length > 0) {
      addCode(codes, 'chart_to_table')
      const tableVisual = {
        v: 1,
        title: out.title,
        blocks: [{
          type: 'table',
          columns: ['Категория', 'Значение'],
          rows: labels.slice(0, 40).map(l => [l, '—']),
        }],
      }
      try {
        validateVisual(tableVisual)
        return { targetKind: 'visual', value: tableVisual }
      } catch {
        return null
      }
    }
    return null
  }

  out.series = cleanSeries
  if (typeof shaped.unit === 'string' && shaped.unit.trim()) {
    out.unit = coerceString(shaped.unit, 32, codes)
  }
  if (typeof shaped.source === 'string' && shaped.source.trim()) {
    out.source = coerceString(shaped.source, 300, codes)
  }
  if (typeof shaped.stacked === 'boolean' && (out.type === 'bar' || out.type === 'area')) {
    out.stacked = shaped.stacked
  } else if (shaped.stacked !== undefined) addCode(codes, 'unknown_key_dropped')
  if (typeof shaped.horizontal === 'boolean' && out.type === 'bar') {
    out.horizontal = shaped.horizontal
  } else if (shaped.horizontal !== undefined) addCode(codes, 'unknown_key_dropped')
  if (typeof shaped.smooth === 'boolean' && (out.type === 'line' || out.type === 'area')) {
    out.smooth = shaped.smooth
  } else if (shaped.smooth !== undefined) addCode(codes, 'unknown_key_dropped')

  try {
    validateChart(out)
    return { targetKind: 'chart', value: out }
  } catch {
    return null
  }
}

function fixExpression(expr, ids, codes, depth = 0) {
  if (depth > 8) return 0
  if (typeof expr === 'number') return Number.isFinite(expr) ? expr : 0
  if (typeof expr === 'string') return ids.has(expr) ? expr : 0
  if (!Array.isArray(expr) || expr.length < 3) return 0
  const ops = new Set(['+', '-', '*', '/', 'min', 'max', 'pow'])
  let [op, left, right] = expr
  if (!ops.has(op) && typeof expr[1] === 'string' && ops.has(expr[1])) {
    addCode(codes, 'shape_coerced')
    op = expr[1]
    left = expr[0]
    right = expr[2]
  }
  if (op === 'pow' && expr.length > 3) addCode(codes, 'shape_coerced')
  if (!ops.has(op)) return 0
  return [op, fixExpression(left, ids, codes, depth + 1), fixExpression(right, ids, codes, depth + 1)]
}

export function coerceWidgetPayload(raw, codes = []) {
  const shaped = repairShape(raw, 'widget', codes)
  if (!isPlainRecord(shaped)) return null
  const out = { ...shaped, v: 1 }
  if (shaped.v !== 1) addCode(codes, 'missing_filled')
  const lowTpl = typeof out.template === 'string' ? out.template.trim().toLowerCase() : ''
  const tpl = WIDGET_TEMPLATE_ALIASES[lowTpl] ?? lowTpl
  if (tpl !== out.template) addCode(codes, 'enum_coerced')
  out.template = tpl

  if (out.source !== undefined) {
    if (typeof out.source === 'string' && out.source.trim()) out.source = coerceString(out.source, 200, codes)
    else { delete out.source; addCode(codes, 'unknown_key_dropped') }
  }

  if (tpl === 'mortgage') {
    const allowed = new Set(['v', 'template', 'priceRub', 'downRub', 'annualPct', 'years'])
    for (const k of Object.keys(out)) if (!allowed.has(k)) { delete out[k]; addCode(codes, 'unknown_key_dropped') }
    out.priceRub = Math.max(0, Math.min(1e10, coerceNumber(out.priceRub, codes, { fallback: 0 })))
    out.downRub = Math.max(0, Math.min(out.priceRub, coerceNumber(out.downRub, codes, { fallback: 0 })))
    out.annualPct = Math.max(0, Math.min(100, coerceNumber(out.annualPct, codes, { fallback: 0 })))
    out.years = Math.max(1, Math.min(50, Math.round(coerceNumber(out.years, codes, { fallback: 1 }))))
  } else if (tpl === 'calculator') {
    const allowed = new Set(['v', 'template', 'title', 'inputs', 'result', 'source'])
    for (const k of Object.keys(out)) if (!allowed.has(k)) { delete out[k]; addCode(codes, 'unknown_key_dropped') }
    out.title = coerceString(out.title, 120, codes, 'Калькулятор')
    const rawInputs = Array.isArray(out.inputs) ? out.inputs.slice(0, 5) : []
    if (Array.isArray(out.inputs) && out.inputs.length > 5) addCode(codes, 'blocks_truncated')
    const ids = new Set()
    const inputs = []
    for (const inp of rawInputs) {
      if (!isPlainRecord(inp)) continue
      let min = coerceNumber(inp.min, codes, { fallback: 0 })
      let max = coerceNumber(inp.max, codes, { fallback: 100 })
      if (min > max) { [min, max] = [max, min]; addCode(codes, 'number_coerced') }
      if (min === max) max = min + 1
      let step = coerceNumber(inp.step, codes, { fallback: 1 })
      if (step <= 0 || step > max - min) { step = Math.min(1, max - min); addCode(codes, 'missing_filled') }
      const val = Math.max(min, Math.min(max, coerceNumber(inp.value, codes, { fallback: min })))
      const iid = typeof inp.id === 'string' && /^[a-z]/i.test(inp.id) ? inp.id.slice(0, 32).replace(/[^a-z\d_-]/gi, '_') : `p${inputs.length}`
      if (ids.has(iid)) continue
      ids.add(iid)
      const clean = {
        id: iid,
        label: coerceString(inp.label, 80, codes, iid),
        min, max, step, value: val,
      }
      if (typeof inp.unit === 'string' && inp.unit.trim()) clean.unit = coerceString(inp.unit, 24, codes)
      inputs.push(clean)
    }
    out.inputs = inputs
    const res = isPlainRecord(out.result) ? out.result : {}
    out.result = {
      label: coerceString(res.label, 80, codes, 'Итог'),
      expression: fixExpression(res.expression, ids, codes),
      ...(typeof res.unit === 'string' && res.unit.trim() ? { unit: coerceString(res.unit, 24, codes) } : {}),
    }
  } else if (tpl === 'compare') {
    const allowed = new Set(['v', 'template', 'title', 'criteria', 'options', 'source'])
    for (const k of Object.keys(out)) if (!allowed.has(k)) { delete out[k]; addCode(codes, 'unknown_key_dropped') }
    out.title = coerceString(out.title, 120, codes, 'Сравнение')
    const criteria = (Array.isArray(out.criteria) ? out.criteria.slice(0, 6) : [])
      .filter(isPlainRecord)
      .map((c, idx) => ({
        id: typeof c.id === 'string' && /^[a-z]/i.test(c.id) ? c.id.slice(0, 32).replace(/[^a-z\d_-]/gi, '_') : `c${idx}`,
        label: coerceString(c.label, 80, codes, `Критерий ${idx + 1}`),
      }))
    out.criteria = criteria
    const options = (Array.isArray(out.options) ? out.options.slice(0, 8) : [])
      .filter(isPlainRecord)
      .map((o, idx) => {
        const scores = {}
        for (const c of criteria) {
          const s = coerceNumber(o.scores?.[c.id], codes, { fallback: 0 })
          scores[c.id] = Math.max(0, Math.min(5, Math.round(s)))
        }
        return { label: coerceString(o.label, 100, codes, `Вариант ${idx + 1}`), scores }
      })
    out.options = options
  } else if (tpl === 'seats') {
    const allowed = new Set(['v', 'template', 'title', 'session', 'priceRub', 'limit', 'rows', 'source'])
    for (const k of Object.keys(out)) if (!allowed.has(k)) { delete out[k]; addCode(codes, 'unknown_key_dropped') }
    out.title = coerceString(out.title, 120, codes, 'Зал')
    out.session = coerceString(out.session, 150, codes, 'Сеанс')
    out.priceRub = Math.max(0, Math.min(100_000, coerceNumber(out.priceRub, codes, { fallback: 500 })))
    out.limit = Math.max(1, Math.min(10, Math.round(coerceNumber(out.limit, codes, { fallback: 2 }))))
    const rows = Array.isArray(out.rows) ? out.rows.slice(0, 8).map(r => String(r ?? '').replace(/[^.x]/g, '.').slice(0, 10)) : []
    const w = Math.max(2, Math.min(10, Math.max(...rows.map(r => r.length), 2)))
    out.rows = rows.map(r => {
      if (r.length !== w) addCode(codes, 'row_padded')
      return r.padEnd(w, '.')
    })
  } else {
    return null
  }

  try {
    validateWidget(out)
    return { targetKind: 'widget', value: out }
  } catch {
    return null
  }
}

export function coerceA2UIPayload(raw, codes = []) {
  const shaped = repairShape(raw, 'a2ui', codes)
  const arr = Array.isArray(shaped) ? shaped : (isPlainRecord(shaped) ? [shaped] : null)
  if (!arr || arr.length === 0) return null

  const COMPONENT_NAMES = ['Text', 'Row', 'Column', 'List', 'Card', 'Divider', 'Button', 'TextField', 'Slider', 'CheckBox', 'ChoicePicker', 'Tabs', 'Chart', 'DataTable', 'Mortgage', 'SeatMap']
  const KNOWN_OPS = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface']
  const fixedStream = []

  for (const env of arr.slice(0, 64)) {
    if (!isPlainRecord(env)) continue
    const nextEnv = { version: '1.0' }
    if (env.version !== '1.0') addCode(codes, 'enum_coerced')
    const ops = Object.keys(env).filter(k => KNOWN_OPS.includes(k))
    if (ops.length === 0) continue
    if (ops.length > 1) addCode(codes, 'unknown_key_dropped')
    const op = ops[0]
    const msg = isPlainRecord(env[op]) ? { ...env[op] } : null
    if (!msg) continue
    if (Array.isArray(msg.components)) {
      const comps = []
      const presentIds = new Set()
      for (const c of msg.components) {
        if (!isPlainRecord(c) || typeof c.id !== 'string') continue
        const comp = { ...c }
        const low = typeof comp.component === 'string' ? comp.component.trim().toLowerCase() : ''
        const matched = COMPONENT_NAMES.find(n => n.toLowerCase() === low)
        if (matched) {
          if (matched !== comp.component) addCode(codes, 'enum_coerced')
          comp.component = matched
        } else {
          addCode(codes, 'block_downgraded')
          comp.component = 'Text'
          comp.text = coerceString(comp.text ?? comp.label ?? comp.id, 400, codes, comp.id)
          for (const k of Object.keys(comp)) if (!['id', 'component', 'text', '@catalogId', '@accessibility', 'weight'].includes(k)) delete comp[k]
        }
        presentIds.add(comp.id)
        comps.push(comp)
      }
      for (const comp of comps) {
        if (Array.isArray(comp.children)) {
          const valid = comp.children.filter(id => presentIds.has(id))
          if (valid.length !== comp.children.length) addCode(codes, 'item_dropped')
          comp.children = valid
        }
      }
      msg.components = comps
    }
    if (op === 'createSurface' && Array.isArray(msg.components)) {
      const dataModel = isPlainRecord(msg.dataModel) ? { ...msg.dataModel } : {}
      for (const comp of msg.components) {
        const val = comp.value
        if (isPlainRecord(val) && typeof val['@path'] === 'string' && val['@path'].startsWith('/')) {
          const parts = val['@path'].slice(1).split('/').filter(Boolean)
          if (parts.length === 1 && !Object.hasOwn(dataModel, parts[0])) {
            addCode(codes, 'missing_filled')
            dataModel[parts[0]] = comp.component === 'CheckBox' ? false : (comp.component === 'Slider' ? (comp.min ?? 0) : (comp.component === 'ChoicePicker' ? [] : ''))
          }
        }
      }
      msg.dataModel = dataModel
    }
    nextEnv[op] = msg
    fixedStream.push(nextEnv)
  }

  if (fixedStream.length === 0) return null
  const candidate = Array.isArray(shaped) ? fixedStream : fixedStream[0]
  try {
    validateA2UI(candidate)
    return { targetKind: 'a2ui', value: candidate }
  } catch {
    return null
  }
}

export function repairMermaidSource(input, codes = []) {
  if (typeof input !== 'string') return null
  let s = input.trim()
  const next = s
    .replace(/%%\{[\s\S]*?\}%%/g, () => { addCode(codes, 'mermaid_sanitized'); return '' })
    .replace(/<br\s*\/?>/gi, () => { addCode(codes, 'mermaid_sanitized'); return ' ' })
    .replace(/^(?:[ \t]*(?:click|href|classDef|linkStyle|style|callback|links?)\b[^\n]*)(?:\n|$)/gmi, () => {
      addCode(codes, 'mermaid_sanitized')
      return ''
    })
  // Quote flowchart node labels containing special characters `[...]` / `(...)`
  const quoted = next.replace(/(\b[A-Za-z_][A-Za-z0-9_-]*)(\[([^\]\n"]+)\])/g, (full, id, _br, label) => {
    if (/[()[\]{},|:]/.test(label)) {
      addCode(codes, 'mermaid_quoted')
      return `${id}["${label.replace(/"/g, '#quot;')}"]`
    }
    return full
  })
  try {
    const validated = validateDiagram(quoted)
    return validated
  } catch {
    return null
  }
}
