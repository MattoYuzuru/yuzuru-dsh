import { parseData } from '../state.js'
import { validateVisual } from '../visual.js'
import { parseVisualSource } from '../visual-source.js'
import { validateChart } from '../chart.js'
import { validateWidget } from '../widgets.js'
import { validateA2UI } from '../a2ui.js'
import { validateDiagram } from '../diagram.js'
import {
  CANONICAL_LANGS,
  EXCLUDED_SLOT_LANGS,
  KIND_FOR_LANG,
  LANG_FOR_KIND,
  TEXT_LIKE_LANGS,
  VISUAL_BLOCK_TYPES,
  WHITELIST_LANGS,
  detectKind,
  normalizeLangAlias,
} from './detect.js'
import { hasDuplicateArrayKey, repairSyntax } from './syntax.js'
import { extractValueStrings, tolerantRead } from './reader.js'
import {
  coerceA2UIPayload,
  coerceChartPayload,
  coerceVisualPayload,
  coerceWidgetPayload,
  repairMermaidSource,
  repairShape,
} from './coerce.js'
import { recoverIslands } from './islands.js'
import { buildTextCard } from './text-card.js'

const MAX_WHITELIST_LEN = 262_144
const MAX_CANONICAL_LEN = 65_536
const MAX_TOTAL_OVERSIZE = 262_144
const MEMO_LIMIT = 50
const MEMO_MAX_BYTES = 4 * 1024 * 1024
const memo = new Map()
let memoBytes = 0

function validateStrict(kind, value) {
  switch (kind) {
    case 'visual': return validateVisual(value)
    case 'chart': return validateChart(value)
    case 'widget': return validateWidget(value)
    case 'a2ui': return validateA2UI(value)
    case 'mermaid': return validateDiagram(value)
    default: throw new Error('unsupported kind')
  }
}

function coerceByKind(value, kind, codes) {
  switch (kind) {
    case 'visual': return coerceVisualPayload(value, codes)
    case 'chart': return coerceChartPayload(value, codes)
    case 'widget': return coerceWidgetPayload(value, codes)
    case 'a2ui': return coerceA2UIPayload(value, codes)
    default: return null
  }
}

function collectObjectStrings(node, counts = new Map()) {
  if (typeof node === 'string') {
    if (node.trim() !== '') counts.set(node, (counts.get(node) ?? 0) + 1)
    return counts
  }
  if (Array.isArray(node)) {
    for (const item of node) collectObjectStrings(item, counts)
    return counts
  }
  if (node && typeof node === 'object') {
    for (const v of Object.values(node)) collectObjectStrings(v, counts)
  }
  return counts
}

function stringCompleteness(expectedCounts, actualObj) {
  if (expectedCounts.size === 0) return { ratio: 1, lost: 0 }
  const actualCounts = collectObjectStrings(actualObj)
  let expectedTotal = 0
  let matchedTotal = 0
  for (const [str, count] of expectedCounts) {
    expectedTotal += count
    matchedTotal += Math.min(count, actualCounts.get(str) ?? 0)
  }
  return {
    ratio: expectedTotal > 0 ? matchedTotal / expectedTotal : 1,
    lost: Math.max(0, expectedTotal - matchedTotal),
  }
}

function hasContentAbsorption(obj) {
  if (!obj || typeof obj !== 'object') return false
  if (!Array.isArray(obj) && Array.isArray(obj.blocks)) {
    const allowed = new Set(['v', 'title', 'subtitle', 'footer', 'blocks'])
    for (const [k, v] of Object.entries(obj)) {
      if (!allowed.has(k) && v && typeof v === 'object') {
        const s = JSON.stringify(v)
        for (const bt of VISUAL_BLOCK_TYPES) {
          if (s.includes(`"${bt}"`)) return true
        }
      }
    }
  }
  const checkStrKey = (val) => {
    if (typeof val === 'string' && /^"[A-Za-z0-9_$-]+"\s*:/.test(val.trim())) return true
    return false
  }
  if (Array.isArray(obj?.blocks)) {
    for (const b of obj.blocks) {
      if (checkStrKey(b?.text) || checkStrKey(b?.title)) return true
    }
  }
  return false
}

const LOSSY_CODES = new Set([
  'truncated_closed', 'truncated_value', 'block_dropped', 'item_dropped', 'row_dropped',
  'text_truncated', 'labels_truncated', 'rows_truncated', 'row_truncated', 'series_truncated',
  'blocks_truncated', 'bars_flattened', 'block_downgraded', 'bars_to_table', 'segments_to_table',
  'chart_to_table', 'table_split', 'ndjson_conflict', 'ndjson_extra_dropped',
  'duplicate_key_dropped', 'expression_fixed', 'widget_input_dropped',
  'a2ui_op_dropped', 'a2ui_component_replaced',
])

function buildUserNotice(status, { repairs, truncatedInput, keptCount, totalCount }) {
  if (status === 'clean') return undefined
  if (repairs.includes('trailing_stripped') && !truncatedInput && !repairs.includes('truncated_closed')) {
    return status === 'partial' && keptCount && totalCount
      ? `Показано ${keptCount} из ${totalCount} элементов`
      : 'Блок восстановлен автоматически'
  }
  if (truncatedInput || repairs.includes('truncated_closed')) {
    return 'Блок выглядит оборванным — показано то, что есть'
  }
  if (status === 'partial' && Number.isInteger(keptCount) && Number.isInteger(totalCount) && keptCount < totalCount) {
    return `Показано ${keptCount} из ${totalCount} элементов`
  }
  if (status === 'repaired') return 'Блок восстановлен автоматически'
  if (status === 'partial') return 'Блок восстановлен с упрощением'
  return undefined
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj
  Object.freeze(obj)
  if (Array.isArray(obj)) {
    for (const item of obj) deepFreeze(item)
  } else {
    for (const val of Object.values(obj)) deepFreeze(val)
  }
  return obj
}

function estimateEntryBytes(key, value) {
  return key.length * 2 + (typeof value?.text === 'string' ? value.text.length * 2 : 0) + 512
}

function memoGet(key) {
  if (!memo.has(key)) return undefined
  const entry = memo.get(key)
  memo.delete(key)
  memo.set(key, entry)
  return entry.result
}

function memoSet(key, value) {
  const bytes = estimateEntryBytes(key, value)
  if (bytes > MEMO_MAX_BYTES) return
  if (memo.has(key)) {
    memoBytes -= memo.get(key).bytes
    memo.delete(key)
  }
  while (memo.size >= MEMO_LIMIT || memoBytes + bytes > MEMO_MAX_BYTES) {
    const oldest = memo.keys().next().value
    if (oldest === undefined) break
    memoBytes -= memo.get(oldest).bytes
    memo.delete(oldest)
  }
  const frozen = deepFreeze(structuredClone(value))
  memo.set(key, { result: frozen, bytes })
  memoBytes += bytes
}

export function clearHealCache() {
  memo.clear()
  memoBytes = 0
}

export function getHealCacheStats() {
  return { entries: memo.size, bytes: memoBytes }
}

export function heal(rawLang, rawCode, meta = '', options = {}) {
  const { streaming = false, _testHook } = options
  if (streaming) return null

  const normalizedLang = normalizeLangAlias(rawLang)
  const code = typeof rawCode === 'string' ? rawCode : ''
  const metaStr = typeof meta === 'string' ? meta : ''
  const cacheKey = `${normalizedLang}\0${metaStr}\0${code}`
  if (typeof _testHook !== 'function') {
    const cached = memoGet(cacheKey)
    if (cached) return structuredClone(cached)
  }

  let result
  try {
    if (typeof _testHook === 'function') _testHook()
    result = computeHeal(normalizedLang, code, metaStr)
  } catch {
    let card
    try {
      card = buildTextCard(code)
    } catch {
      card = { empty: true, value: { v: 1, blocks: [{ type: 'note', text: 'Пустой блок' }] } }
    }
    return {
      status: 'degraded',
      kind: 'visual',
      lang: 'dsh-visual',
      text: code,
      value: card.value,
      repairs: ['heal_threw'],
      notice: 'Блок восстановлен в упрощённом виде',
    }
  }
  if (typeof _testHook !== 'function') {
    memoSet(cacheKey, result)
  }
  return structuredClone(result)
}

function computeHeal(normalizedLang, rawCode, meta) {
  const isCanonical = CANONICAL_LANGS.has(normalizedLang)
  const isWhitelist = WHITELIST_LANGS.has(normalizedLang)
  const isTextLike = TEXT_LIKE_LANGS.has(normalizedLang)

  if (EXCLUDED_SLOT_LANGS.has(normalizedLang) || (!isCanonical && !isWhitelist)) {
    return { status: 'unrelated', kind: null, lang: normalizedLang, text: rawCode, repairs: [] }
  }

  let effectiveCode = rawCode
  let metaPrepended = false
  if (meta && /^\s*[\[{]/.test(meta) && isCanonical && normalizedLang !== 'mermaid') {
    effectiveCode = `${meta.trimEnd()}\n${rawCode}`
    metaPrepended = true
  }

  if (!effectiveCode.trim()) {
    return isCanonical
      ? {
        status: 'degraded',
        kind: 'visual',
        lang: 'dsh-visual',
        text: effectiveCode,
        value: buildTextCard('').value,
        repairs: ['empty_block'],
      }
      : { status: 'unrelated', kind: null, lang: normalizedLang, text: rawCode, repairs: [] }
  }

  if (!isCanonical && effectiveCode.length > MAX_WHITELIST_LEN) {
    return { status: 'unrelated', kind: null, lang: normalizedLang, text: rawCode, repairs: [] }
  }

  if (isCanonical && effectiveCode.length > MAX_TOTAL_OVERSIZE) {
    const card = buildTextCard(effectiveCode)
    return {
      status: 'degraded',
      kind: 'visual',
      lang: 'dsh-visual',
      text: effectiveCode,
      value: card.value,
      repairs: ['oversize_degraded'],
      notice: 'Блок превышает допустимый размер — показана текстовая выжимка',
    }
  }

  // Mermaid fast + repair path
  if (normalizedLang === 'mermaid') {
    try {
      const validated = validateDiagram(effectiveCode)
      return { status: 'clean', kind: 'mermaid', lang: 'mermaid', text: validated, value: validated, repairs: [] }
    } catch {
      const codes = []
      const repaired = repairMermaidSource(effectiveCode, codes)
      if (repaired) {
        return {
          status: 'repaired',
          kind: 'mermaid',
          lang: 'mermaid',
          text: repaired,
          value: repaired,
          repairs: codes,
          notice: buildUserNotice('repaired', { repairs: codes, truncatedInput: false }),
        }
      }
      return {
        status: 'degraded',
        kind: 'mermaid',
        lang: 'mermaid',
        text: effectiveCode,
        repairs: ['mermaid_failed'],
        notice: 'Схему не удалось построить',
      }
    }
  }

  let targetKind = isCanonical ? KIND_FOR_LANG[normalizedLang] : null
  const isOversize = effectiveCode.trim().replace(/\r\n/g, '\n').length > MAX_CANONICAL_LEN

  // Whitelist requires strong signature before entering heal pipeline
  if (!isCanonical) {
    const det = detectKind(effectiveCode)
    if (det.strength !== 'strong') {
      return { status: 'unrelated', kind: null, lang: normalizedLang, text: rawCode, repairs: [] }
    }
    targetKind = det.kind
  }

  // Fast path: untouched parseVisualSource (canonical visual only) + parseData + strict validate
  // Handles syntactically valid documents up to MAX_TOTAL_OVERSIZE (262_144 chars), including 65KB-262KB dsh-ui/a2ui.
  const hasDupKeys = hasDuplicateArrayKey(effectiveCode)
  if ((isCanonical || normalizedLang === 'json') && !metaPrepended && !hasDupKeys) {
    try {
      const { value, notice } = (isCanonical && targetKind === 'visual' && !isOversize)
        ? parseVisualSource(effectiveCode)
        : { value: parseData(effectiveCode), notice: undefined }
      validateStrict(targetKind, value)
      return {
        status: notice ? 'repaired' : 'clean',
        kind: targetKind,
        lang: LANG_FOR_KIND[targetKind],
        text: effectiveCode,
        value,
        repairs: notice ? ['visual_source_repaired'] : [],
        ...(notice ? { notice } : {}),
      }
    } catch {
      // Check kind_switched on canonical fence ONLY after strict failure
      if (isCanonical) {
        const switched = detectKind(effectiveCode)
        if (switched.kind && switched.kind !== targetKind && switched.strength === 'strong') {
          try {
            const val = parseData(effectiveCode)
            validateStrict(switched.kind, val)
            return {
              status: 'repaired',
              kind: switched.kind,
              lang: LANG_FOR_KIND[switched.kind],
              text: effectiveCode,
              value: val,
              repairs: ['kind_switched'],
              kindSwitched: true,
              notice: 'Блок восстановлен автоматически',
            }
          } catch {}
        }
      }
    }
  }

  // Oversize budget (>65536 chars up to 262144 chars):
  // - dsh-ui / a2ui try syntax repair + strict/coerce so valid/repaired oversize widgets/forms render statelessly.
  // - visual / chart try syntax + islands with 60KB budget.
  if (isOversize) {
    const synOver = repairSyntax(effectiveCode, { kindHint: targetKind })
    if (targetKind === 'widget' || targetKind === 'a2ui') {
      try {
        const parsedOver = parseData(synOver.text)
        try {
          validateStrict(targetKind, parsedOver)
          const repairs = [...new Set(synOver.repairs)]
          const status = repairs.some(r => LOSSY_CODES.has(r)) ? 'partial' : (repairs.length ? 'repaired' : 'clean')
          return {
            status,
            kind: targetKind,
            lang: LANG_FOR_KIND[targetKind],
            text: synOver.text,
            value: parsedOver,
            repairs,
            notice: buildUserNotice(status, { repairs, truncatedInput: synOver.truncatedInput }),
          }
        } catch {
          const coerceCodes = []
          const coerced = coerceByKind(parsedOver, targetKind, coerceCodes)
          if (coerced) {
            const repairs = [...new Set([...synOver.repairs, ...coerceCodes])]
            const status = repairs.some(r => LOSSY_CODES.has(r)) ? 'partial' : 'repaired'
            return {
              status,
              kind: coerced.targetKind,
              lang: LANG_FOR_KIND[coerced.targetKind],
              text: JSON.stringify(coerced.value),
              value: coerced.value,
              repairs,
              notice: buildUserNotice(status, { repairs, truncatedInput: synOver.truncatedInput }),
            }
          }
        }
      } catch {}
    } else {
      const codes = ['oversize_truncated', ...synOver.repairs]
      const isl = recoverIslands(synOver.text, targetKind, codes, { maxBytes: 60_000 })
      if (isl) {
        return {
          status: 'partial',
          kind: isl.targetKind,
          lang: LANG_FOR_KIND[isl.targetKind],
          text: JSON.stringify(isl.value),
          value: isl.value,
          repairs: [...new Set(codes)],
          keptCount: isl.keptCount,
          totalCount: isl.totalCount,
          notice: isl.keptCount < isl.totalCount
            ? `Показано ${isl.keptCount} из ${isl.totalCount} элементов`
            : 'Блок урезан до безопасного размера',
        }
      }
    }
    const card = buildTextCard(effectiveCode)
    return {
      status: 'degraded',
      kind: 'visual',
      lang: 'dsh-visual',
      text: effectiveCode,
      value: card.value,
      repairs: ['oversize_degraded'],
      notice: 'Блок слишком большой — показана текстовая выжимка',
    }
  }

  // Syntax repair stage
  const syn = repairSyntax(effectiveCode, { kindHint: targetKind })
  if (isTextLike && syn.hasNonWsWrap) {
    return { status: 'unrelated', kind: null, lang: normalizedLang, text: rawCode, repairs: [] }
  }

  // Baseline string multiset captured right after syntax/wrap for preservation guard
  const expectedStrings = extractValueStrings(syn.text)

  // Try parseVisualSource (canonical visual only) + parseData after syntax repair
  let directParsed = null
  let directParseOk = false
  let directSourceRepairs = []
  try {
    const parsedOut = (isCanonical && targetKind === 'visual')
      ? parseVisualSource(syn.text)
      : { value: parseData(syn.text), notice: undefined }
    directParsed = parsedOut.value
    directParseOk = true
    if (parsedOut.notice) directSourceRepairs.push('visual_source_repaired')
  } catch {}

  if (directParseOk) {
    const skipCompletenessGuard = directSourceRepairs.includes('visual_source_repaired')
    const sc = skipCompletenessGuard ? { lost: 0 } : stringCompleteness(expectedStrings, directParsed)
    // Try strict first, then shape + kind coercion
    try {
      validateStrict(targetKind, directParsed)
      const allRepairs = [...new Set([...(metaPrepended ? ['meta_prepended'] : []), ...syn.repairs, ...directSourceRepairs])]
      const status = (sc.lost > 0 || allRepairs.some(r => LOSSY_CODES.has(r))) ? 'partial' : (allRepairs.length ? 'repaired' : 'clean')
      return {
        status,
        kind: targetKind,
        lang: LANG_FOR_KIND[targetKind],
        text: syn.text,
        value: directParsed,
        repairs: allRepairs,
        notice: buildUserNotice(status, { repairs: allRepairs, truncatedInput: syn.truncatedInput }),
      }
    } catch {
      const coerceCodes = []
      const coerced = coerceByKind(directParsed, targetKind, coerceCodes)
      if (coerced) {
        const allRepairs = [...new Set([...(metaPrepended ? ['meta_prepended'] : []), ...syn.repairs, ...directSourceRepairs, ...coerceCodes])]
        const status = (sc.lost > 0 || allRepairs.some(r => LOSSY_CODES.has(r))) ? 'partial' : 'repaired'
        return {
          status,
          kind: coerced.targetKind,
          lang: LANG_FOR_KIND[coerced.targetKind],
          text: JSON.stringify(coerced.value),
          value: coerced.value,
          repairs: allRepairs,
          notice: buildUserNotice(status, { repairs: allRepairs, truncatedInput: syn.truncatedInput }),
        }
      }
    }
  }

  // TolerantReader structural pass + root-close candidate scoring
  const { candidates } = tolerantRead(syn.text)
  let best = null

  for (const cand of candidates) {
    let candText = cand.text
    const candRepairs = [...cand.repairs]
    if (cand.repairs.length > 0) {
      for (let pass = 0; pass < 2; pass++) {
        const post = repairSyntax(candText, { kindHint: targetKind })
        for (const r of post.repairs) {
          if (!candRepairs.includes(r)) candRepairs.push(r)
        }
        if (post.text === candText) break
        candText = post.text
      }
    }

    let parsed
    try {
      const res = (isCanonical && targetKind === 'visual') ? parseVisualSource(candText) : { value: parseData(candText) }
      parsed = res.value
    } catch {
      continue
    }

    const coerceCodes = []
    let finalObj = null
    let finalKind = targetKind
    try {
      const shaped = repairShape(parsed, targetKind, coerceCodes)
      validateStrict(targetKind, shaped)
      finalObj = shaped
    } catch {
      const coerced = coerceByKind(parsed, targetKind, coerceCodes)
      if (coerced) {
        finalObj = coerced.value
        finalKind = coerced.targetKind
      }
    }
    if (!finalObj) continue

    const absorbed = hasContentAbsorption(parsed)
    const validBlocks = finalKind === 'visual'
      ? (finalObj.blocks?.length ?? 0)
      : (finalKind === 'chart' ? (finalObj.series?.length ?? 1) : 1)
    const dropped = coerceCodes.filter(c => c === 'block_dropped' || c === 'item_dropped').length
    const sc = stringCompleteness(expectedStrings, parsed)

    const score = [
      absorbed ? 1 : 0,        // lower is better: 0 = no absorption
      -validBlocks,            // higher valid block count preferred
      dropped,                 // fewer dropped items preferred
      -sc.ratio,               // higher string completeness preferred
      cand.k,                  // smaller k preferred
    ]

    const isBetter = (a, b) => {
      for (let idx = 0; idx < a.length; idx++) {
        if (a[idx] !== b[idx]) return a[idx] < b[idx]
      }
      return false
    }

    if (!best || isBetter(score, best.score)) {
      best = {
        score,
        cand: { ...cand, text: candText, repairs: candRepairs },
        coerceCodes,
        finalObj,
        finalKind,
        sc,
      }
    }
  }

  if (best) {
    const allRepairs = [...new Set([
      ...(metaPrepended ? ['meta_prepended'] : []),
      ...syn.repairs,
      ...best.cand.repairs,
      ...best.coerceCodes,
    ])]
    const hasLoss = best.sc.lost > 0 || allRepairs.some(r => LOSSY_CODES.has(r))
    const status = hasLoss ? 'partial' : 'repaired'
    return {
      status,
      kind: best.finalKind,
      lang: LANG_FOR_KIND[best.finalKind],
      text: JSON.stringify(best.finalObj),
      value: best.finalObj,
      repairs: allRepairs,
      notice: buildUserNotice(status, { repairs: allRepairs, truncatedInput: syn.truncatedInput }),
    }
  }

  // Island recovery stage
  const islandCodes = [...(metaPrepended ? ['meta_prepended'] : []), ...syn.repairs]
  const isl = recoverIslands(syn.text, targetKind, islandCodes)
  if (isl) {
    const allRepairs = [...new Set(islandCodes)]
    return {
      status: 'partial',
      kind: isl.targetKind,
      lang: LANG_FOR_KIND[isl.targetKind],
      text: JSON.stringify(isl.value),
      value: isl.value,
      repairs: allRepairs,
      keptCount: isl.keptCount,
      totalCount: isl.totalCount,
      notice: buildUserNotice('partial', {
        repairs: allRepairs,
        truncatedInput: syn.truncatedInput,
        keptCount: isl.keptCount,
        totalCount: isl.totalCount,
      }),
    }
  }

  // For whitelist languages: if 0 valid blocks remain -> return unrelated (`children` code-block) per G1/§3.2!
  if (!isCanonical) {
    return {
      status: 'unrelated',
      kind: null,
      lang: normalizedLang,
      text: rawCode,
      repairs: ['all_blocks_dropped'],
    }
  }

  // Canonical final fallback: degraded readable text-card (never raw JSON code block)
  const card = buildTextCard(effectiveCode)
  return {
    status: 'degraded',
    kind: 'visual',
    lang: 'dsh-visual',
    text: effectiveCode,
    value: card.value,
    repairs: [...new Set([...syn.repairs, 'all_blocks_dropped'])],
    notice: card.empty ? undefined : 'Исходный формат повреждён — показана текстовая карточка',
  }
}
