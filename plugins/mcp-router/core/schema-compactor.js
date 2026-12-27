/**
 * JSON Schema compactor for `@local/dsh-mcp-router`.
 *
 * Strips FastMCP / Pydantic / Zod schema inflation (`title`, `$schema`,
 * `$id`, `anyOf: [{ type: X }, { type: "null" }]`, `default: null` on
 * nullable properties, unreferenced `$defs`, excessive whitespace) while
 * preserving every property name, type, enum, required list, constraint,
 * and nested structure so the LLM can invoke tools accurately in 1 turn.
 *
 * Supports `detail: 'compact' | 'full'`.
 */

const DEFAULT_MAX_PROP_DESC_CHARS = 240
const DEFAULT_MAX_TOOL_DESC_CHARS = 420

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function cleanDescription(text, maxChars) {
  if (typeof text !== 'string') return ''
  let s = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\bDefaults?\s+to\s+None\.?/gi, '')
    .replace(/\bOptional\.\s*Default(?:s)?:\s*null\.?/gi, '')
    .trim()
  if (maxChars > 0 && s.length > maxChars) {
    s = `${s.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`
  }
  return s
}

function isNullSchema(branch) {
  if (!isPlainObject(branch)) return false
  if (branch.type === 'null') return true
  if (Array.isArray(branch.enum) && branch.enum.length === 1 && branch.enum[0] === null) return true
  if (Object.hasOwn(branch, 'const') && branch.const === null) return true
  return false
}

function collectRefs(node, refs) {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs)
    return
  }
  if (!isPlainObject(node)) return
  if (typeof node.$ref === 'string') {
    refs.add(node.$ref)
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === 'object') collectRefs(val, refs)
  }
}

function pruneUnusedDefs(root) {
  for (const defKey of ['$defs', 'definitions']) {
    if (!isPlainObject(root[defKey])) continue
    const defs = root[defKey]
    const allRefs = new Set()
    // Collect refs from outside the defs container first
    for (const [k, v] of Object.entries(root)) {
      if (k === defKey) continue
      collectRefs(v, allRefs)
    }
    // Fixed-point transitive closure over referenced definitions
    const usedNames = new Set()
    const prefix = `#/${defKey}/`
    const queue = []
    for (const ref of allRefs) {
      if (ref.startsWith(prefix)) {
        const name = ref.slice(prefix.length)
        if (Object.hasOwn(defs, name) && !usedNames.has(name)) {
          usedNames.add(name)
          queue.push(name)
        }
      }
    }
    while (queue.length > 0) {
      const name = queue.shift()
      const nestedRefs = new Set()
      collectRefs(defs[name], nestedRefs)
      for (const ref of nestedRefs) {
        if (ref.startsWith(prefix)) {
          const target = ref.slice(prefix.length)
          if (Object.hasOwn(defs, target) && !usedNames.has(target)) {
            usedNames.add(target)
            queue.push(target)
          }
        }
      }
    }
    if (usedNames.size === 0) {
      delete root[defKey]
    } else {
      const pruned = {}
      for (const name of Object.keys(defs)) {
        if (usedNames.has(name)) pruned[name] = defs[name]
      }
      root[defKey] = pruned
    }
  }
}

function compactNode(node, opts, depth = 0) {
  if (Array.isArray(node)) {
    return node.map((item) => compactNode(item, opts, depth + 1))
  }
  if (!isPlainObject(node)) return node

  const out = {}
  let nullable = node.nullable === true

  // Handle `type: ["string", "null"]`
  if (Array.isArray(node.type)) {
    const nonNull = node.type.filter((t) => t !== 'null')
    if (nonNull.length < node.type.length) nullable = true
    if (nonNull.length === 1) out.type = nonNull[0]
    else if (nonNull.length > 1) out.type = nonNull
    else out.type = 'null'
  } else if (typeof node.type === 'string') {
    out.type = node.type
  }

  // Handle Pydantic / JSON Schema `anyOf` or `oneOf` nullable collapse
  for (const unionKey of ['anyOf', 'oneOf']) {
    if (!Array.isArray(node[unionKey])) continue
    const compactedBranches = node[unionKey].map((b) => compactNode(b, opts, depth + 1))
    const nonNull = compactedBranches.filter((b) => !isNullSchema(b))
    const hadNull = nonNull.length < compactedBranches.length
    if (hadNull) nullable = true

    if (nonNull.length === 1 && isPlainObject(nonNull[0])) {
      // Collapse single non-null branch directly into `out`!
      const single = nonNull[0]
      for (const [k, v] of Object.entries(single)) {
        if (k === 'description' && typeof node.description === 'string' && node.description.trim()) {
          continue
        }
        if (out[k] === undefined) out[k] = v
      }
      if (single.nullable === true) nullable = true
    } else if (nonNull.length > 1) {
      // If all branches are pure primitive `{ type: '...' }` objects, collapse into `type: [...]`
      const pureTypes = nonNull.every(
        (b) => isPlainObject(b) && typeof b.type === 'string' && Object.keys(b).length === 1,
      )
      if (pureTypes && out.type === undefined) {
        out.type = [...new Set(nonNull.map((b) => b.type))]
      } else {
        out[unionKey] = nonNull
      }
    } else if (hadNull && out.type === undefined) {
      out.type = 'null'
    }
  }

  if (Array.isArray(node.allOf)) {
    const compactedAll = node.allOf.map((b) => compactNode(b, opts, depth + 1))
    if (compactedAll.length === 1 && isPlainObject(compactedAll[0])) {
      for (const [k, v] of Object.entries(compactedAll[0])) {
        if (out[k] === undefined) out[k] = v
      }
    } else if (compactedAll.length > 0) {
      out.allOf = compactedAll
    }
  }

  // Copy preserved fields, stripping redundant metadata (`title`, `$schema`, `$id`, `examples`, etc.)
  for (const [key, value] of Object.entries(node)) {
    if (
      key === 'title' ||
      key === '$schema' ||
      key === '$id' ||
      key === 'examples' ||
      key === 'example' ||
      key === '$comment' ||
      key === 'readOnly' ||
      key === 'writeOnly' ||
      key === 'deprecated' ||
      key === 'type' ||
      key === 'nullable' ||
      key === 'anyOf' ||
      key === 'oneOf' ||
      key === 'allOf'
    ) {
      continue
    }

    if (key === 'description') {
      const cleaned = cleanDescription(value, opts.maxPropDescChars)
      if (cleaned) out.description = cleaned
      continue
    }

    if (key === 'properties' && isPlainObject(value)) {
      const props = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = compactNode(propSchema, opts, depth + 1)
      }
      if (Object.keys(props).length > 0 || depth === 0) {
        out.properties = props
      }
      continue
    }

    if (key === 'required') {
      if (Array.isArray(value) && value.length > 0) {
        out.required = [...new Set(value.map((r) => String(r)))]
      }
      continue
    }

    if (key === 'additionalProperties') {
      if (value === false) {
        out.additionalProperties = false
      } else if (isPlainObject(value)) {
        const compactedAp = compactNode(value, opts, depth + 1)
        if (Object.keys(compactedAp).length > 0) {
          out.additionalProperties = compactedAp
        }
      }
      // `additionalProperties: true` is JSON Schema's default; omit in compact mode.
      continue
    }

    if (key === 'items') {
      out.items = compactNode(value, opts, depth + 1)
      continue
    }

    if (key === 'prefixItems' && Array.isArray(value)) {
      out.prefixItems = value.map((item) => compactNode(item, opts, depth + 1))
      continue
    }

    if ((key === '$defs' || key === 'definitions') && isPlainObject(value)) {
      const defs = {}
      for (const [defName, defSchema] of Object.entries(value)) {
        defs[defName] = compactNode(defSchema, opts, depth + 1)
      }
      if (Object.keys(defs).length > 0) {
        out[key] = defs
      }
      continue
    }

    if (key === 'const' || key === 'enum') {
      out[key] = structuredClone(value)
      continue
    }

    if (key === 'default') {
      // Strip redundant `default: null` when nullable; keep meaningful non-null defaults intact.
      if (value === null && nullable) continue
      out.default = value !== null && typeof value === 'object' ? structuredClone(value) : value
      continue
    }

    if (isPlainObject(value) || Array.isArray(value)) {
      out[key] = compactNode(value, opts, depth + 1)
    } else if (value !== undefined) {
      out[key] = value
    }
  }

  if (nullable) {
    out.nullable = true
    if (out.default === null) delete out.default
  }

  if (depth === 0) {
    pruneUnusedDefs(out)
  }

  return out
}

/**
 * Compact a JSON Schema according to `detail: 'compact' | 'full'`.
 *
 * @param {object} schema
 * @param {{ detail?: 'compact' | 'full', maxPropDescChars?: number }} [options]
 */
export function compactSchema(schema, options = {}) {
  const detail = options.detail === 'full' ? 'full' : 'compact'
  if (!isPlainObject(schema)) {
    return { type: 'object', properties: {} }
  }
  if (detail === 'full') {
    return structuredClone(schema)
  }
  const opts = {
    maxPropDescChars:
      Number.isFinite(options.maxPropDescChars) && options.maxPropDescChars >= 0
        ? Math.trunc(options.maxPropDescChars)
        : DEFAULT_MAX_PROP_DESC_CHARS,
  }
  return compactNode(schema, opts, 0)
}

/**
 * Compact an MCP tool definition `{ name, description, inputSchema }`.
 *
 * @param {object} tool
 * @param {{ detail?: 'compact' | 'full', maxToolDescChars?: number, maxPropDescChars?: number }} [options]
 */
export function compactTool(tool, options = {}) {
  const detail = options.detail === 'full' ? 'full' : 'compact'
  const rawDesc = typeof tool?.description === 'string' ? tool.description : ''
  const rawSchema = tool?.inputSchema ?? tool?.parameters ?? { type: 'object', properties: {} }

  if (detail === 'full') {
    return {
      name: String(tool?.name ?? ''),
      description: rawDesc,
      inputSchema: structuredClone(rawSchema),
    }
  }

  const maxToolDescChars =
    Number.isFinite(options.maxToolDescChars) && options.maxToolDescChars >= 0
      ? Math.trunc(options.maxToolDescChars)
      : DEFAULT_MAX_TOOL_DESC_CHARS

  return {
    name: String(tool?.name ?? ''),
    description: cleanDescription(rawDesc, maxToolDescChars),
    inputSchema: compactSchema(rawSchema, {
      detail: 'compact',
      maxPropDescChars: options.maxPropDescChars,
    }),
  }
}

/**
 * Measure byte and token reduction between a raw schema and its compacted form.
 */
export function measureSchemaCompression(rawSchema, compactedSchema) {
  const rawBytes = Buffer.byteLength(JSON.stringify(rawSchema ?? {}), 'utf8')
  const compactBytes = Buffer.byteLength(JSON.stringify(compactedSchema ?? {}), 'utf8')
  const savedBytes = Math.max(0, rawBytes - compactBytes)
  const reductionRatio = rawBytes > 0 ? savedBytes / rawBytes : 0
  return {
    rawBytes,
    compactBytes,
    savedBytes,
    reductionRatio,
    reductionPercent: Number((reductionRatio * 100).toFixed(2)),
    rawTokensEst: Math.ceil(rawBytes / 4),
    compactTokensEst: Math.ceil(compactBytes / 4),
  }
}
