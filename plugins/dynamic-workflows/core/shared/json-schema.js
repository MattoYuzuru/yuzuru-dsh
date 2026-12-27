/**
 * Lightweight JSON Schema subset validator, fenced JSON extractor, and quota/rate-limit detector.
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function validateJsonSchema(schema, value, path = 'value') {
  if (!schema || typeof schema !== 'object') return []
  const errors = []

  if (Array.isArray(schema.oneOf)) {
    let matches = 0
    for (const branch of schema.oneOf) {
      if (validateJsonSchema(branch, value, path).length === 0) matches += 1
    }
    if (matches !== 1) {
      errors.push(`${path} must match exactly one oneOf branch (matched ${matches})`)
    }
    return errors
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(v => Object.is(v, value))) {
    errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`)
    return errors
  }

  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value)) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`)
    return errors
  }

  const expectedType = schema.type
  if (!expectedType) return errors

  if (expectedType === 'object') {
    if (!isPlainObject(value)) {
      errors.push(`${path} must be an object`)
      return errors
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) {
          errors.push(`missing required property "${path}.${key}"`)
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, key) && value[key] !== undefined) {
        errors.push(...validateJsonSchema(propSchema, value[key], `${path}.${key}`))
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          errors.push(`unexpected property "${path}.${key}"`)
        }
      }
    }
    return errors
  }

  if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path} must be an array`)
      return errors
    }
    if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateJsonSchema(schema.items, value[i], `${path}[${i}]`))
      }
    }
    return errors
  }

  if (expectedType === 'string') {
    if (typeof value !== 'string') errors.push(`${path} must be a string`)
    return errors
  }

  if (expectedType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path} must be a finite number`)
    return errors
  }

  if (expectedType === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) errors.push(`${path} must be an integer`)
    return errors
  }

  if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path} must be a boolean`)
    return errors
  }

  if (expectedType === 'null') {
    if (value !== null) errors.push(`${path} must be null`)
    return errors
  }

  return errors
}

function scanBalancedJsonSpans(raw) {
  const spans = []
  let inString = false
  let escaped = false
  let depth = 0
  let start = -1

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{' || ch === '[') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}' || ch === ']') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          spans.push([start, i + 1])
          start = -1
        }
      }
    }
  }
  return spans
}

export function parseFencedJsonResult(text, schema = null) {
  const raw = String(text ?? '')
  const fencedRe = /```(?:workflow-result|factory-result|json)?\s*\n([\s\S]*?)```/gi
  const matches = [...raw.matchAll(fencedRe)]
  let fallback = null

  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = matches[i][1].trim()
    try {
      const parsed = JSON.parse(candidate)
      if (!schema || validateJsonSchema(schema, parsed).length === 0) return parsed
      if (fallback === null) fallback = parsed
    } catch {
      // try earlier block
    }
  }

  const spans = scanBalancedJsonSpans(raw)
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const [s, e] = spans[i]
    try {
      const parsed = JSON.parse(raw.slice(s, e))
      if (!schema || validateJsonSchema(schema, parsed).length === 0) return parsed
      if (fallback === null) fallback = parsed
    } catch {
      // try earlier span
    }
  }

  return fallback
}
