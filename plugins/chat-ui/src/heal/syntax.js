const ZERO_WIDTH = /^[\uFEFF\u200B-\u200D]+|[\uFEFF\u200B-\u200D]+$/g
const SMART_OPEN = new Set(['“', '”', '„'])
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const DUPLICATE_MERGE_KEYS = new Set([
  'blocks', 'series', 'children', 'items', 'rows', 'data', 'options', 'criteria', 'inputs',
])
const SIGN_ANCHOR = /(?=["']?(?:v|blocks|labels|series|template|version|createSurface)["']?\s*:)/

function addCode(codes, code) {
  if (!codes.includes(code)) codes.push(code)
}

function stripOuterWrapper(raw) {
  let s = raw
  let stripped = false
  let strippedNonWs = false
  const cleanedBom = s.replace(ZERO_WIDTH, '')
  if (cleanedBom !== s) {
    stripped = true
    s = cleanedBom
  }
  const trimmed = s.trim()
  const fenceMatch = /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\1\s*$/.exec(trimmed)
  if (fenceMatch) {
    s = fenceMatch[3]
    stripped = true
    strippedNonWs = true
  }
  return { text: s, stripped, strippedNonWs }
}

function endsTruncated(textAfterWrap) {
  const trimmed = textAfterWrap.trimEnd()
  if (!trimmed) return false
  const last = trimmed[trimmed.length - 1]
  if (last !== '}' && last !== ']') return true
  let inStr = false
  let quote = ''
  let escaped = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inStr) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote || (SMART_OPEN.has(quote) && SMART_OPEN.has(ch))) {
        inStr = false
      }
    } else if (ch === '"' || ch === "'" || ch === '`' || ch === '“' || ch === '„') {
      inStr = true
      quote = ch
    }
  }
  return inStr
}

function splitTopLevelJsonObjects(text) {
  const objects = []
  let i = 0
  const n = text.length
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++
    if (i >= n) break
    if (text[i] !== '{') return null
    const start = i
    let depth = 0
    let inStr = false
    let quote = ''
    let escaped = false
    while (i < n) {
      const ch = text[i]
      if (inStr) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === quote) inStr = false
      } else {
        if (ch === '"' || ch === "'") {
          inStr = true
          quote = ch
        } else if (ch === '{' || ch === '[') {
          depth++
        } else if (ch === '}' || ch === ']') {
          depth--
          if (depth === 0) {
            i++
            objects.push(text.slice(start, i))
            break
          }
          if (depth < 0) return null
        }
      }
      i++
    }
    if (depth !== 0) return null
  }
  return objects.length >= 2 ? objects : null
}

function tryMergeNdjson(text, kindHint) {
  const parts = splitTopLevelJsonObjects(text)
  if (!parts) return null
  const parsed = []
  for (const part of parts) {
    try {
      parsed.push(JSON.parse(part))
    } catch {
      return null
    }
  }
  const first = parsed[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return { text: parts[0], merged: true }
  if (kindHint === 'visual' || Array.isArray(first.blocks)) {
    const mergedBlocks = Array.isArray(first.blocks) ? [...first.blocks] : []
    for (let idx = 1; idx < parsed.length; idx++) {
      const extra = parsed[idx]
      if (extra && typeof extra === 'object' && Array.isArray(extra.blocks)) {
        mergedBlocks.push(...extra.blocks)
      }
    }
    return { text: JSON.stringify({ ...first, blocks: mergedBlocks }), merged: true }
  }
  return { text: parts[0], merged: true }
}

function stripProseAroundRoot(text, codes) {
  const trimmed = text.trim()
  if (!trimmed) return text
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '{' || first === '[') && (last === '}' || last === ']')) return text

  // If the beginning itself is an already complete valid JSON root, keep prefix and strip trailing prose.
  if (first === '{' || first === '[') {
    const single = (() => {
      let depth = 0
      let inStr = false
      let esc = false
      for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]
        if (inStr) {
          if (esc) esc = false
          else if (ch === '\\') esc = true
          else if (ch === '"') inStr = false
        } else {
          if (ch === '"') inStr = true
          else if (ch === '{' || ch === '[') depth++
          else if (ch === '}' || ch === ']') {
            depth--
            if (depth === 0) return i
          }
        }
      }
      return -1
    })()
    if (single >= 0) {
      const prefix = trimmed.slice(0, single + 1)
      try {
        JSON.parse(prefix)
        if (trimmed.slice(single + 1).trim()) addCode(codes, 'trailing_stripped')
        return prefix
      } catch {}
    }
  }

  const endPos = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (endPos < 0) return text
  const trailing = trimmed.slice(endPos + 1).trim()

  const starts = []
  for (let i = 0; i < endPos && starts.length < 20; i++) {
    if (trimmed[i] === '{' || trimmed[i] === '[') starts.push(i)
  }
  for (const s of starts) {
    const slice = trimmed.slice(s, endPos + 1)
    try {
      JSON.parse(slice)
      if (s > 0 && trimmed.slice(0, s).trim()) addCode(codes, 'wrap_stripped')
      if (trailing) addCode(codes, 'trailing_stripped')
      return slice
    } catch {}
  }

  // Anchor fallback around signature keys
  const anchor = SIGN_ANCHOR.exec(trimmed)
  if (anchor) {
    const braceIdx = trimmed.lastIndexOf('{', anchor.index)
    if (braceIdx >= 0) {
      if (braceIdx > 0 && trimmed.slice(0, braceIdx).trim()) addCode(codes, 'wrap_stripped')
      if (trailing) addCode(codes, 'trailing_stripped')
      return trimmed.slice(braceIdx, endPos + 1)
    }
  }
  if (starts.length > 0 && starts[0] > 0 && trimmed.slice(0, starts[0]).trim()) {
    addCode(codes, 'wrap_stripped')
    if (trailing) addCode(codes, 'trailing_stripped')
    return trimmed.slice(starts[0], endPos + 1)
  }
  if (trailing) {
    addCode(codes, 'trailing_stripped')
    return trimmed.slice(0, endPos + 1)
  }
  return text
}

function stripComments(text, codes) {
  let out = ''
  let i = 0
  const n = text.length
  let inStr = false
  let quote = ''
  let escaped = false
  let changed = false
  while (i < n) {
    const ch = text[i]
    if (inStr) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote || (SMART_OPEN.has(quote) && SMART_OPEN.has(ch))) inStr = false
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`' || ch === '“' || ch === '„') {
      inStr = true
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      changed = true
      i += 2
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      changed = true
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++
      if (i < n) i += 2
      continue
    }
    out += ch
    i++
  }
  if (changed) addCode(codes, 'comments_removed')
  return out
}

function normalizeStringsAndEscapes(text, codes) {
  let out = ''
  let i = 0
  const n = text.length
  const VALID_ESCAPE = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u'])
  while (i < n) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`' || ch === '“' || ch === '„') {
      const open = ch
      const isSmart = SMART_OPEN.has(open)
      const isSingleOrBacktick = open === "'" || open === '`'
      if (isSmart) addCode(codes, 'smart_quotes')
      if (isSingleOrBacktick) addCode(codes, 'quotes_normalized')
      out += '"'
      i++
      while (i < n) {
        const c = text[i]
        if (c === '\\' && i + 1 < n) {
          const next = text[i + 1]
          if (next === "'" || next === '`') {
            addCode(codes, 'escape_fixed')
            out += next
            i += 2
            continue
          }
          if (VALID_ESCAPE.has(next)) {
            out += c + next
            i += 2
            continue
          }
          addCode(codes, 'escape_fixed')
          out += next === '"' ? '\\"' : next
          i += 2
          continue
        }
        if (!isSmart && c === open) {
          out += '"'
          i++
          break
        }
        if (isSmart && (c === '”' || c === '“')) {
          out += '"'
          i++
          break
        }
        if (c === '"' && (isSingleOrBacktick || isSmart)) {
          out += '\\"'
          i++
          continue
        }
        if (c === '\n') {
          addCode(codes, 'control_escaped')
          out += '\\n'
          i++
          continue
        }
        if (c === '\r') {
          addCode(codes, 'control_escaped')
          out += '\\r'
          i++
          continue
        }
        if (c === '\t') {
          addCode(codes, 'control_escaped')
          out += '\\t'
          i++
          continue
        }
        const code = c.charCodeAt(0)
        if (code < 0x20) {
          addCode(codes, 'control_escaped')
          out += `\\u${code.toString(16).padStart(4, '0')}`
          i++
          continue
        }
        out += c
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function normalizeUnquotedAndLiterals(text, codes) {
  let out = ''
  let i = 0
  const n = text.length
  const stack = []
  let expectingKey = false
  let afterValue = false

  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      const start = i
      i++
      let esc = false
      while (i < n) {
        if (esc) esc = false
        else if (text[i] === '\\') esc = true
        else if (text[i] === '"') { i++; break }
        i++
      }
      out += text.slice(start, i)
      if (stack[stack.length - 1] === '{') expectingKey = false
      afterValue = true
      continue
    }
    if (/\s/.test(ch)) {
      out += ch
      i++
      continue
    }
    if (ch === '{') {
      stack.push('{')
      expectingKey = true
      afterValue = false
      out += ch
      i++
      continue
    }
    if (ch === '[') {
      stack.push('[')
      expectingKey = false
      afterValue = false
      out += ch
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      stack.pop()
      expectingKey = false
      afterValue = true
      out += ch
      i++
      continue
    }
    if (ch === ',') {
      expectingKey = stack[stack.length - 1] === '{'
      afterValue = false
      out += ch
      i++
      continue
    }
    if (ch === ':') {
      expectingKey = false
      afterValue = false
      out += ch
      i++
      continue
    }

    // Bare keys when object expects key
    if (expectingKey && /[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(text.slice(i))
      if (m) {
        let j = i + m[0].length
        while (j < n && /\s/.test(text[j])) j++
        if (text[j] === ':') {
          addCode(codes, 'keys_quoted')
          out += `"${m[0]}"`
          i += m[0].length
          expectingKey = false
          afterValue = true
          continue
        }
      }
    }

    // Literals normalization
    const lit = /^(True|False|None|undefined|NaN|[+-]?Infinity)\b/.exec(text.slice(i))
    if (lit && !expectingKey) {
      const token = lit[1]
      const rep = token === 'True' ? 'true' : token === 'False' ? 'false' : 'null'
      addCode(codes, 'literals_normalized')
      out += rep
      i += token.length
      afterValue = true
      continue
    }

    // Hex / +prefixed / leading-dot / overflow numbers
    if (!expectingKey && !afterValue) {
      const hex = /^0[xX][0-9a-fA-F]+/.exec(text.slice(i))
      if (hex) {
        addCode(codes, 'number_normalized')
        const val = Number.parseInt(hex[0], 16)
        out += Number.isFinite(val) ? String(val) : 'null'
        i += hex[0].length
        afterValue = true
        continue
      }
      const num = /^([+-]?)(?:(\.\d+)|(\d+(?:\.\d+)?))([eE][+-]?\d+)?/.exec(text.slice(i))
      if (num) {
        const rawNum = num[0]
        let normalized = rawNum
        if (normalized.startsWith('+')) {
          normalized = normalized.slice(1)
          addCode(codes, 'number_normalized')
        }
        if (/^-?\./.test(normalized)) {
          normalized = normalized.startsWith('-') ? `-0${normalized.slice(1)}` : `0${normalized}`
          addCode(codes, 'number_normalized')
        }
        if (/^-?0\d+(?!\.)/.test(normalized)) {
          const parsedInt = Number(normalized)
          if (Number.isFinite(parsedInt)) {
            normalized = String(parsedInt)
            addCode(codes, 'number_normalized')
          }
        }
        const evaluated = Number(normalized)
        if (!Number.isFinite(evaluated)) {
          addCode(codes, 'number_normalized')
          out += 'null'
        } else {
          out += normalized
        }
        i += rawNum.length
        afterValue = true
        continue
      }
    }

    out += ch
    i++
  }
  return out
}

function stripTrailingCommas(text, codes) {
  let out = ''
  let i = 0
  const n = text.length
  let changed = false
  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      const start = i
      i++
      let esc = false
      while (i < n) {
        if (esc) esc = false
        else if (text[i] === '\\') esc = true
        else if (text[i] === '"') { i++; break }
        i++
      }
      out += text.slice(start, i)
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < n && /\s/.test(text[j])) j++
      if (j < n && (text[j] === '}' || text[j] === ']')) {
        changed = true
        i++
        continue
      }
    }
    out += ch
    i++
  }
  if (changed) addCode(codes, 'trailing_comma')
  return out
}

function dropUnsafeKeys(text, codes) {
  if (!/"(?:__proto__|prototype|constructor)"/.test(text)) return text
  const n = text.length
  let out = ''
  let i = 0
  let dropped = false

  const skipString = (pos) => {
    pos++
    let esc = false
    while (pos < n) {
      if (esc) esc = false
      else if (text[pos] === '\\') esc = true
      else if (text[pos] === '"') return pos + 1
      pos++
    }
    return pos
  }

  const skipValue = (pos) => {
    while (pos < n && /\s/.test(text[pos])) pos++
    if (pos >= n) return pos
    const c = text[pos]
    if (c === '"') return skipString(pos)
    if (c === '{' || c === '[') {
      let d = 0
      while (pos < n) {
        if (text[pos] === '"') { pos = skipString(pos); continue }
        if (text[pos] === '{' || text[pos] === '[') d++
        else if (text[pos] === '}' || text[pos] === ']') { d--; pos++; if (d === 0) return pos; continue }
        pos++
      }
      return pos
    }
    while (pos < n && !/[,}\]\s]/.test(text[pos])) pos++
    return pos
  }

  while (i < n) {
    if (text[i] === '"') {
      const end = skipString(i)
      const rawKey = text.slice(i + 1, end - 1)
      let j = end
      while (j < n && /\s/.test(text[j])) j++
      if (UNSAFE_KEYS.has(rawKey) && text[j] === ':') {
        dropped = true
        let valEnd = skipValue(j + 1)
        while (valEnd < n && /\s/.test(text[valEnd])) valEnd++
        if (text[valEnd] === ',') {
          valEnd++
        } else {
          // Remove preceding comma if this was last entry
          let back = out.length - 1
          while (back >= 0 && /\s/.test(out[back])) back--
          if (back >= 0 && out[back] === ',') {
            out = out.slice(0, back) + out.slice(back + 1)
          }
        }
        i = valEnd
        continue
      }
      out += text.slice(i, end)
      i = end
      continue
    }
    out += text[i]
    i++
  }
  if (dropped) addCode(codes, 'unsafe_key_dropped')
  return out
}

function escapeInnerQuotes(text, codes) {
  try {
    JSON.parse(text)
    return text
  } catch {}
  const candidates = []
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') {
        let j = i + 1
        while (j < text.length && /\s/.test(text[j])) j++
        const next = text[j]
        if (next && next !== ':' && next !== ',' && next !== '}' && next !== ']') {
          candidates.push(i)
          if (candidates.length >= 4) break
          continue
        }
        inStr = false
      }
    } else if (ch === '"') {
      inStr = true
    }
  }
  if (candidates.length === 0) return text
  const total = 1 << candidates.length
  for (let mask = 1; mask < Math.min(total, 16); mask++) {
    let attempt = ''
    let prev = 0
    for (let k = 0; k < candidates.length; k++) {
      if (mask & (1 << k)) {
        const idx = candidates[k]
        attempt += text.slice(prev, idx) + '\\"'
        prev = idx + 1
      }
    }
    attempt += text.slice(prev)
    try {
      JSON.parse(attempt)
      addCode(codes, 'quote_escaped')
      return attempt
    } catch {}
  }
  return text
}

function dropOrphanKeys(text, codes) {
  const n = text.length
  let out = ''
  let i = 0
  const stack = []
  let expectingKey = false
  let dropped = false

  const skipWs = (pos) => {
    while (pos < n && /\s/.test(text[pos])) pos++
    return pos
  }
  const skipString = (pos) => {
    pos++
    let esc = false
    while (pos < n) {
      if (esc) esc = false
      else if (text[pos] === '\\') esc = true
      else if (text[pos] === '"') return pos + 1
      pos++
    }
    return pos
  }
  const trimPrevComma = () => {
    let back = out.length - 1
    while (back >= 0 && /\s/.test(out[back])) back--
    if (back >= 0 && out[back] === ',') {
      out = out.slice(0, back) + out.slice(back + 1)
    }
  }

  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      const end = skipString(i)
      const isClosed = end > i + 1 && text[end - 1] === '"'
      if (expectingKey && stack[stack.length - 1] === '{' && isClosed) {
        const afterKey = skipWs(end)
        if (afterKey >= n || text[afterKey] === ',' || text[afterKey] === '}') {
          dropped = true
          if (afterKey < n && text[afterKey] === ',') {
            i = afterKey + 1
          } else {
            trimPrevComma()
            i = afterKey
          }
          continue
        }
        if (text[afterKey] === ':') {
          const afterColon = skipWs(afterKey + 1)
          if (afterColon >= n || text[afterColon] === ',' || text[afterColon] === '}' || text[afterColon] === ']') {
            dropped = true
            if (afterColon < n && text[afterColon] === ',') {
              i = afterColon + 1
            } else {
              trimPrevComma()
              i = afterColon
            }
            continue
          }
        }
      }
      out += text.slice(i, end)
      i = end
      if (stack[stack.length - 1] === '{') expectingKey = false
      continue
    }
    if (ch === '{') {
      stack.push('{')
      expectingKey = true
    } else if (ch === '[') {
      stack.push('[')
      expectingKey = false
    } else if (ch === '}' || ch === ']') {
      stack.pop()
      expectingKey = false
    } else if (ch === ',') {
      expectingKey = stack[stack.length - 1] === '{'
    } else if (ch === ':') {
      expectingKey = false
    }
    out += ch
    i++
  }

  if (dropped) addCode(codes, 'orphan_key_dropped')
  return out
}

export function hasDuplicateArrayKey(text) {
  if (typeof text !== 'string' || !text) return false
  const n = text.length
  const stack = []
  let expectingKey = false
  let i = 0
  while (i < n) {
    const ch = text[i]
    if (ch === '"') {
      const start = i
      i++
      let esc = false
      while (i < n) {
        if (esc) esc = false
        else if (text[i] === '\\') esc = true
        else if (text[i] === '"') { i++; break }
        i++
      }
      const frame = stack[stack.length - 1]
      if (frame && frame.type === '{' && expectingKey) {
        const key = text.slice(start + 1, i - 1)
        let j = i
        while (j < n && /\s/.test(text[j])) j++
        if (text[j] === ':' && DUPLICATE_MERGE_KEYS.has(key)) {
          if (frame.keys.has(key)) return true
          frame.keys.add(key)
        }
        expectingKey = false
      }
      continue
    }
    if (ch === '{') {
      stack.push({ type: '{', keys: new Set() })
      expectingKey = true
    } else if (ch === '[') {
      stack.push({ type: '[' })
      expectingKey = false
    } else if (ch === '}' || ch === ']') {
      stack.pop()
      expectingKey = false
    } else if (ch === ',') {
      expectingKey = stack[stack.length - 1]?.type === '{'
    } else if (ch === ':') {
      expectingKey = false
    }
    i++
  }
  return false
}

function mergeDuplicateKeys(text, codes) {
  if (!hasDuplicateArrayKey(text)) return text
  // Parse object entries recursively on JSON-like object structures preserving all array elements
  let i = 0
  const n = text.length
  const skipWs = () => { while (i < n && /\s/.test(text[i])) i++ }
  const readValue = () => {
    skipWs()
    if (i >= n) throw new Error('eof')
    const ch = text[i]
    if (ch === '"') {
      const start = i++
      let esc = false
      while (i < n) {
        if (esc) esc = false
        else if (text[i] === '\\') esc = true
        else if (text[i] === '"') { i++; return JSON.parse(text.slice(start, i)) }
        i++
      }
      throw new Error('unterminated')
    }
    if (ch === '{') {
      i++
      const obj = Object.create(null)
      skipWs()
      if (text[i] === '}') { i++; return obj }
      while (i < n) {
        skipWs()
        if (text[i] !== '"') throw new Error('expected key')
        const key = readValue()
        skipWs()
        if (text[i] !== ':') throw new Error('expected colon')
        i++
        const val = readValue()
        if (Object.hasOwn(obj, key)) {
          if (DUPLICATE_MERGE_KEYS.has(key) && Array.isArray(obj[key]) && Array.isArray(val)) {
            obj[key] = [...obj[key], ...val]
            addCode(codes, 'duplicate_key_merged')
          } else if (JSON.stringify(obj[key]) === JSON.stringify(val)) {
            addCode(codes, 'duplicate_key_merged')
          } else {
            addCode(codes, 'duplicate_key_dropped')
          }
        } else {
          obj[key] = val
        }
        skipWs()
        if (text[i] === ',') { i++; continue }
        if (text[i] === '}') { i++; return obj }
        throw new Error('expected comma or }')
      }
      throw new Error('unterminated object')
    }
    if (ch === '[') {
      i++
      const arr = []
      skipWs()
      if (text[i] === ']') { i++; return arr }
      while (i < n) {
        arr.push(readValue())
        skipWs()
        if (text[i] === ',') { i++; continue }
        if (text[i] === ']') { i++; return arr }
        throw new Error('expected comma or ]')
      }
      throw new Error('unterminated array')
    }
    const start = i
    while (i < n && !/[,}\]\s]/.test(text[i])) i++
    return JSON.parse(text.slice(start, i))
  }

  try {
    const merged = readValue()
    skipWs()
    if (i === n) return JSON.stringify(merged)
  } catch {}
  return text
}

export function repairSyntax(raw, { kindHint } = {}) {
  const codes = []
  if (typeof raw !== 'string') {
    return { text: '', repairs: codes, hasNonWsWrap: false, truncatedInput: false }
  }

  const wrap = stripOuterWrapper(raw)
  let s = wrap.text
  if (wrap.stripped) addCode(codes, 'wrap_stripped')
  const truncatedInput = endsTruncated(s)

  const ndjson = tryMergeNdjson(s, kindHint)
  if (ndjson) {
    s = ndjson.text
    addCode(codes, 'ndjson_split')
  }

  s = stripProseAroundRoot(s, codes)
  s = stripComments(s, codes)
  s = normalizeStringsAndEscapes(s, codes)
  s = normalizeUnquotedAndLiterals(s, codes)
  s = dropOrphanKeys(s, codes)
  s = stripTrailingCommas(s, codes)
  s = dropUnsafeKeys(s, codes)
  s = mergeDuplicateKeys(s, codes)
  s = escapeInnerQuotes(s, codes)

  return {
    text: s,
    repairs: codes,
    hasNonWsWrap: wrap.strippedNonWs,
    truncatedInput,
  }
}
