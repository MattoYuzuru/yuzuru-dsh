import { extractValueStrings } from './reader.js'

const KEY_RE = /"([A-Za-z0-9_$-]{1,40})"\s*:\s*"((?:[^"\\]|\\.)*)"/g
const BOLD_KEYS = new Set(['title', 'label', 'text', 'heading', 'by', 'subtitle'])

function unescapeJsonString(s) {
  try {
    return JSON.parse(`"${s}"`)
  } catch {
    return s.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
  }
}

export function buildTextCard(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || /^\{\s*(?:["']v["']\s*:\s*1\s*,?\s*)?(?:["']blocks["']\s*:\s*\[\s*\])?\s*\}$/.test(trimmed)) {
    return {
      empty: true,
      value: { v: 1, blocks: [{ type: 'note', text: 'Пустой блок' }] },
    }
  }

  const lines = []
  for (const match of trimmed.matchAll(KEY_RE)) {
    const key = match[1]
    if (key === 'type' || key === 'v' || key === 'tone' || key === 'icon' || key === 'template' || key === 'version') continue
    const val = unescapeJsonString(match[2]).trim()
    if (!val) continue
    lines.push(BOLD_KEYS.has(key) ? `**${val.slice(0, 220)}**` : `${key}: ${val.slice(0, 200)}`)
    if (lines.length >= 120) break
  }

  if (lines.length === 0) {
    const multiset = extractValueStrings(trimmed)
    for (const s of multiset.keys()) {
      const clean = s.trim()
      if (clean) lines.push(clean.slice(0, 220))
      if (lines.length >= 120) break
    }
  }

  if (lines.length === 0) {
    return {
      empty: true,
      value: { v: 1, blocks: [{ type: 'note', text: 'Пустой блок' }] },
    }
  }

  const shown = lines.slice(0, 60)
  const extra = lines.length - shown.length
  const blocks = shown.map(text => ({ type: 'text', text }))
  if (extra > 0) {
    blocks.push({ type: 'note', text: `… ещё ${extra}` })
  }

  return {
    empty: false,
    value: {
      v: 1,
      blocks: blocks.slice(0, 64),
    },
  }
}
