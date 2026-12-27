const ARRAY_FIELD_KEYS = new Set([
  'blocks', 'series', 'children', 'items', 'rows', 'columns',
  'options', 'criteria', 'inputs', 'labels', 'tabs', 'components',
])

function addCode(codes, code) {
  if (!codes.includes(code)) codes.push(code)
}

function skipWs(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++
  return i
}

function scanStringEnd(text, start) {
  let i = start + 1
  let esc = false
  while (i < text.length) {
    const ch = text[i]
    if (esc) esc = false
    else if (ch === '\\') esc = true
    else if (ch === '"') return { end: i + 1, closed: true }
    i++
  }
  return { end: text.length, closed: false }
}

/**
 * Deterministic string-aware structural JSON reader implementing §4.3:
 * `missing_brace`, `missing_bracket`, `missing_comma`, `object_closed`,
 * `object_opened`, `extra_closer_dropped`, `truncated_closed`.
 * On strictly valid JSON, performs zero edits and returns exact input.
 */
export function runReaderPass(text) {
  const n = text.length
  const codes = []
  const stack = []
  const crossings = []
  let out = ''
  let i = 0
  let lastStruct = ''
  let rootEnded = false
  let trailingNonWsAtCrossing = false

  const top = () => stack[stack.length - 1]
  const needComma = () => {
    const t = top()
    return Boolean(t && t.afterValue && lastStruct !== ',' && stack.length >= 1)
  }

  const pushContainer = (type) => {
    stack.push({ type, expectingKey: type === '{', afterValue: false, lastKey: '' })
  }

  const popMatching = (closer, idx) => {
    const prevDepth = stack.length
    const popped = stack.pop()
    const t = top()
    if (t) {
      t.afterValue = true
      t.expectingKey = false
    }
    lastStruct = closer
    out += closer
    if (prevDepth === 1 && stack.length === 0) {
      const nextPos = skipWs(text, idx + 1)
      if (nextPos < n) {
        trailingNonWsAtCrossing = true
        crossings.push({ pos: idx, closer, nextPos })
      }
      rootEnded = true
    }
    return popped
  }

  while (i < n) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      out += ch
      i++
      continue
    }

    // String literal
    if (ch === '"') {
      const { end, closed } = scanStringEnd(text, i)
      const strTok = text.slice(i, end)
      let after = skipWs(text, end)
      const hasColon = closed && text[after] === ':'
      let t = top()

      if (hasColon && t?.type === '[') {
        if (t.afterValue && lastStruct !== ',') {
          out += ','
          addCode(codes, 'missing_comma')
        }
        out += '{'
        pushContainer('{')
        addCode(codes, 'object_opened')
        t = top()
      } else if (t && t.type === '{' && !t.expectingKey && t.afterValue && lastStruct !== ',') {
        out += ','
        if (hasColon) t.expectingKey = true
        addCode(codes, 'missing_comma')
      } else if (t && t.type === '{' && t.expectingKey && !hasColon && t.afterValue) {
        out += '}'
        stack.pop()
        if (stack.length >= 1) {
          out += ','
          top().afterValue = true
          top().expectingKey = false
        }
        addCode(codes, 'object_closed')
        t = top()
      } else if (t && t.afterValue && lastStruct !== ',' && stack.length >= 1) {
        out += ','
        addCode(codes, 'missing_comma')
      }

      if (closed) {
        out += strTok
        i = end
        t = top()
        if (t) {
          if (t.type === '{' && t.expectingKey && hasColon) {
            t.lastKey = strTok.slice(1, -1)
            t.expectingKey = false
            t.afterValue = false
          } else {
            t.afterValue = true
            t.expectingKey = false
          }
        }
        lastStruct = '"'
      } else {
        out += `${strTok}"`
        i = n
        if (t) {
          t.afterValue = true
          t.expectingKey = false
        }
        addCode(codes, 'truncated_closed')
      }
      continue
    }

    if (ch === '{' || ch === '[') {
      let t = top()
      if (ch === '{' && t?.type === '{' && lastStruct === ':' && ARRAY_FIELD_KEYS.has(t.lastKey)) {
        out += '['
        pushContainer('[')
        addCode(codes, 'array_opened')
        t = top()
      } else if (t?.type === '{' && (t.expectingKey || t.afterValue) && lastStruct !== ':') {
        if (t.expectingKey && lastStruct !== '{' && lastStruct !== ',') {
          // Wait — expectingKey right after `{` means unexpected container when key expected
        }
        if (t.afterValue || t.expectingKey) {
          out += '}'
          stack.pop()
          addCode(codes, 'object_closed')
          if (stack.length >= 1 && lastStruct !== ',') {
            out += ','
            top().afterValue = true
            top().expectingKey = false
          }
        }
      } else if (needComma()) {
        out += ','
        addCode(codes, 'missing_comma')
      }
      out += ch
      pushContainer(ch)
      lastStruct = ch
      i++
      continue
    }

    if (ch === '}' || ch === ']') {
      const expectedOpener = ch === '}' ? '{' : '['
      let t = top()
      if (!t) {
        addCode(codes, 'extra_closer_dropped')
        i++
        continue
      }
      if (t.type === expectedOpener) {
        popMatching(ch, i)
        i++
        continue
      }
      // Mismatched closer: if current frame has a completed value, auto-close it
      if (t.afterValue) {
        const missing = t.type === '{' ? '}' : ']'
        out += missing
        addCode(codes, t.type === '{' ? 'missing_brace' : 'missing_bracket')
        stack.pop()
        if (top()) {
          top().afterValue = true
          top().expectingKey = false
        }
        lastStruct = missing
        // Now re-evaluate same ch on outer stack in next iteration!
        continue
      }
      // Not afterValue and mismatched -> drop extra closer
      addCode(codes, 'extra_closer_dropped')
      i++
      continue
    }

    if (ch === ',') {
      const t = top()
      if (lastStruct === ',' || lastStruct === '{' || lastStruct === '[' || lastStruct === ':') {
        addCode(codes, 'extra_closer_dropped')
        i++
        continue
      }
      out += ','
      lastStruct = ','
      if (t) {
        t.afterValue = false
        t.expectingKey = t.type === '{'
      }
      i++
      continue
    }

    if (ch === ':') {
      out += ':'
      lastStruct = ':'
      const t = top()
      if (t) {
        t.expectingKey = false
        t.afterValue = false
      }
      i++
      continue
    }

    // Numbers, booleans, null
    const tokMatch = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i))
    if (tokMatch) {
      let t = top()
      if (t?.type === '{' && t.expectingKey) {
        out += '}'
        stack.pop()
        addCode(codes, 'object_closed')
        if (stack.length >= 1) {
          out += ','
          top().afterValue = true
        }
      } else if (needComma()) {
        out += ','
        addCode(codes, 'missing_comma')
      }
      out += tokMatch[0]
      i += tokMatch[0].length
      t = top()
      if (t) {
        t.afterValue = true
        t.expectingKey = false
      }
      lastStruct = 'v'
      continue
    }

    out += ch
    i++
  }

  if (stack.length > 0) {
    addCode(codes, 'truncated_closed')
    while (stack.length > 0) {
      const rem = stack.pop()
      out += rem.type === '{' ? '}' : ']'
    }
  }

  // Note zero-mutation invariant: if nothing changed, return exact input
  if (codes.length === 0) return { text, repairs: codes, crossings, rootEnded, trailingNonWsAtCrossing }
  return { text: out, repairs: codes, crossings, rootEnded, trailingNonWsAtCrossing }
}

/**
 * Generates structural candidates for premature root closes (crossings where depth hit 0
 * while more tokens followed) + truncation candidate for trailing prose.
 */
export function tolerantRead(text) {
  const base = runReaderPass(text)
  const candidates = [{ text: base.text, repairs: [...base.repairs], k: 0, kind: 'base' }]

  if (base.crossings.length > 0) {
    const first = base.crossings[0]
    const nextChar = text[first.nextPos]
    if (nextChar !== ',' && nextChar !== '{' && nextChar !== '[') {
      // Truncate cleanly at root boundary (prose trailing after valid root)
      const prefix = text.slice(0, first.pos + 1)
      candidates.push({
        text: prefix,
        repairs: [...base.repairs.filter(c => c !== 'truncated_closed'), 'trailing_stripped'],
        k: 0,
        kind: 'truncate_prose',
      })
    }

    for (let cIdx = 0; cIdx < Math.min(base.crossings.length, 3); cIdx++) {
      const crossing = base.crossings[cIdx]
      // Walk backward from crossing.pos collecting consecutive closer run in input
      const closerIndices = []
      for (let p = crossing.pos; p >= 0 && closerIndices.length < 3; p--) {
        const ch = text[p]
        if (/\s/.test(ch)) continue
        if (ch === '}' || ch === ']') closerIndices.push(p)
        else break
      }
      for (let k = 1; k <= Math.min(closerIndices.length, 3); k++) {
        const removeSet = new Set(closerIndices.slice(0, k))
        let stripped = ''
        for (let p = 0; p < text.length; p++) {
          if (!removeSet.has(p)) stripped += text[p]
        }
        const pass = runReaderPass(stripped)
        candidates.push({
          text: pass.text,
          repairs: [...pass.repairs, `root_close_moved:${k}`],
          k,
          kind: 'root_moved',
        })
      }
    }
  }

  return { base, candidates }
}

/**
 * Extract multiset of non-trivial string literals in JSON-like text (for guard completeness).
 */
export function extractValueStrings(text) {
  const counts = new Map()
  let i = 0
  const n = text.length
  while (i < n) {
    if (text[i] === '"') {
      const { end, closed } = scanStringEnd(text, i)
      const raw = text.slice(i + 1, closed ? end - 1 : end)
      let j = skipWs(text, end)
      let val = raw
      try {
        val = JSON.parse(`"${raw}"`)
      } catch {
        val = raw.replace(/\\(["\\/bfnrt])/g, (_, escCh) => ({
          '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
        }[escCh] ?? escCh))
      }
      if (text[j] !== ':' && val.trim() !== '') {
        counts.set(val, (counts.get(val) ?? 0) + 1)
      }
      i = end
      continue
    }
    i++
  }
  return counts
}

/**
 * Extract raw JSON element slices of top-level array property (`"blocks"` or `"series"`).
 */
export function findTopLevelArraySpans(text, fieldName) {
  const keyRe = new RegExp(`["']?${fieldName}["']?\\s*:\\s*\\[`)
  const m = keyRe.exec(text)
  if (!m) return []
  let i = m.index + m[0].length
  const n = text.length
  const items = []
  while (i < n) {
    i = skipWs(text, i)
    if (i >= n || text[i] === ']' || text[i] === '}') break
    if (text[i] === ',') { i++; continue }
    const start = i
    let depth = 0
    while (i < n) {
      const ch = text[i]
      if (ch === '"') {
        i = scanStringEnd(text, i).end
        continue
      }
      if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') {
        if (depth === 0) break
        depth--
        if (depth === 0) { i++; break }
      } else if (ch === ',' && depth === 0) {
        break
      }
      i++
    }
    const slice = text.slice(start, i).trim()
    if (slice) items.push(slice)
    if (i === start) i++
  }
  return items
}
