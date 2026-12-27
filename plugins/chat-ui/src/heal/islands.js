import { parseData } from '../state.js'
import { validateBlock, validateVisual } from '../visual.js'
import { findTopLevelArraySpans, tolerantRead } from './reader.js'
import { repairSyntax } from './syntax.js'
import { coerceChartPayload, coerceVisualBlock, coerceVisualPayload, countVisualBlocks } from './coerce.js'

function addCode(codes, code) {
  if (!codes.includes(code)) codes.push(code)
}

function liftOrCoerceItem(rawItem, codes, totalRawBlocks) {
  const repaired = repairSyntax(rawItem, { kindHint: 'visual' })
  const read = tolerantRead(repaired.text)
  for (const cand of read.candidates) {
    let parsed
    try {
      parsed = parseData(cand.text)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    // If parent fails direct coercion/validation, try rescuing its valid children
    const direct = coerceVisualBlock(parsed, 0, codes)
    if (direct.length > 0) return direct
    if (Array.isArray(parsed.children)) {
      addCode(codes, 'block_lifted')
      return parsed.children.flatMap(ch => coerceVisualBlock(ch, 0, codes))
    }
  }
  addCode(codes, 'block_dropped')
  return []
}

function revalidateTree(blocks, codes) {
  const kept = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    const nextList = coerceVisualBlock(b, 0, codes)
    for (const candidate of nextList) {
      try {
        validateBlock(candidate, 0, { count: 0 })
        kept.push(candidate)
      } catch {
        addCode(codes, 'block_dropped')
      }
    }
  }
  return kept
}

function extractRootScalar(text, key, limit) {
  const m = new RegExp(`["']?${key}["']?\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text)
  if (!m) return undefined
  try {
    const val = JSON.parse(`"${m[1]}"`).trim()
    return val ? val.slice(0, limit) : undefined
  } catch {
    return undefined
  }
}

export function recoverIslands(text, kind, codes = [], { maxBytes = 65536 } = {}) {
  if (kind === 'chart') {
    const spans = findTopLevelArraySpans(text, 'series')
    const recoveredSeries = []
    for (const sp of spans) {
      const syn = repairSyntax(sp, { kindHint: 'chart' })
      const read = tolerantRead(syn.text)
      for (const cand of read.candidates) {
        try {
          const obj = parseData(cand.text)
          if (obj && typeof obj === 'object') {
            recoveredSeries.push(obj)
            break
          }
        } catch {}
      }
    }
    const labelsMatch = /["']?labels["']?\s*:\s*(\[[\s\S]*?\])/.exec(text)
    let labels = []
    if (labelsMatch) {
      try {
        const synL = repairSyntax(labelsMatch[1])
        labels = parseData(synL.text)
      } catch {}
    }
    const title = extractRootScalar(text, 'title', 180) ?? 'Диаграмма'
    const type = extractRootScalar(text, 'type', 24) ?? 'bar'
    const coerced = coerceChartPayload({ type, title, labels, series: recoveredSeries }, codes)
    if (coerced) {
      return {
        targetKind: coerced.targetKind,
        value: coerced.value,
        keptCount: recoveredSeries.length,
        totalCount: spans.length,
      }
    }
    return null
  }

  if (kind !== 'visual') return null

  const spans = findTopLevelArraySpans(text, 'blocks')
  if (spans.length === 0) return null

  const items = []
  for (const sp of spans) {
    const chunk = liftOrCoerceItem(sp, codes, spans.length)
    items.push(...chunk)
  }

  if (items.length === 0) return null

  const title = extractRootScalar(text, 'title', 180)
  const subtitle = extractRootScalar(text, 'subtitle', 600)
  const footer = extractRootScalar(text, 'footer', 600)

  let blocks = items
  if (blocks.length > 64) {
    addCode(codes, 'blocks_truncated')
    blocks = blocks.slice(0, 64)
  }

  // Prune deepest blocks first, then tail until <= 180 total blocks and <= maxBytes
  const pruneToBudget = () => {
    for (let targetDepth = 6; targetDepth >= 1 && countVisualBlocks(blocks) > 180; targetDepth--) {
      const trimAtDepth = (list, d) => {
        for (let i = list.length - 1; i >= 0 && countVisualBlocks(blocks) > 180; i--) {
          const item = list[i]
          if (!Array.isArray(item.children)) continue
          if (d + 1 >= targetDepth) {
            item.children.pop()
            addCode(codes, 'blocks_truncated')
          } else {
            trimAtDepth(item.children, d + 1)
          }
        }
      }
      trimAtDepth(blocks, 0)
    }
    while (blocks.length > 1 && countVisualBlocks(blocks) > 180) {
      blocks.pop()
      addCode(codes, 'blocks_truncated')
    }
  }
  pruneToBudget()

  // Re-coerce & re-validate each remaining element after pruning (so parents with <min children don't fail!)
  blocks = revalidateTree(blocks, codes)
  if (blocks.length === 0) return null

  // Enforce JSON byte budget <= maxBytes (e.g. 60 KB on oversize fences)
  while (blocks.length > 1) {
    const serializedLen = JSON.stringify({ v: 1, ...(title ? { title } : {}), blocks }).length
    if (serializedLen <= maxBytes) break
    blocks.pop()
    addCode(codes, 'blocks_truncated')
  }

  const root = {
    v: 1,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    blocks,
    ...(footer ? { footer } : {}),
  }
  const final = coerceVisualPayload(root, codes)
  if (!final) return null
  try {
    validateVisual(final.value)
    return {
      targetKind: 'visual',
      value: final.value,
      keptCount: final.value.blocks.length,
      totalCount: spans.length,
    }
  } catch {
    return null
  }
}
