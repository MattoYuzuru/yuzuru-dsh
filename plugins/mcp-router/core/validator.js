/**
 * Zero-dependency recursive JSON Schema validator for `@local/dsh-mcp-router`.
 *
 * Validates `call` arguments locally before hitting upstream MCP servers.
 * Supports `type`, `required`, `enum`, `const`, `properties`, `additionalProperties`,
 * `items`, `prefixItems`, `anyOf`, `oneOf`, `allOf`, `nullable`, `$ref` (`$defs` /
 * `definitions`), numeric bounds, string length/pattern, and array bounds.
 */

import { compactSchema } from './schema-compactor.js'

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false
    }
    return true
  }
  return false
}

function typeOfValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number'
  }
  return typeof value
}

function matchesSingleType(value, expected) {
  switch (expected) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    default:
      return true
  }
}

function isMultipleOf(value, divisor) {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return true
  if (Number.isInteger(value) && Number.isInteger(divisor)) {
    return value % divisor === 0
  }
  const ratio = value / divisor
  if (!Number.isFinite(ratio)) return false
  const nearest = Math.round(ratio)
  return Math.abs(ratio - nearest) <= 1e-9 * Math.max(1, Math.abs(ratio))
}

// Rejects catastrophically nested quantifiers (basic ReDoS guard) and oversized patterns.
const UNSAFE_NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/

function compileSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 512) return null
  if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)) return null
  try {
    return new RegExp(pattern)
  } catch {
    return null
  }
}

function resolveRef(ref, rootSchema) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cursor = rootSchema
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, part)) {
      return null
    }
    cursor = cursor[part]
  }
  return typeof cursor === 'boolean' || isPlainObject(cursor) ? cursor : null
}

function validateNode(value, schema, rootSchema, pathStr, errors, refStack) {
  if (schema === true) return
  if (schema === false) {
    errors.push({
      path: pathStr,
      message: 'value is disallowed by schema (false)',
    })
    return
  }
  if (!isPlainObject(schema)) return

  // `nullable: true` permits `null` cleanly (checked BEFORE `$ref` so `{ $ref, nullable: true }` accepts null)
  if (value === null && schema.nullable === true) {
    return
  }

  // Resolve `$ref` with cycle guard (supports both object and boolean target schemas)
  if (typeof schema.$ref === 'string') {
    if (!refStack.has(schema.$ref)) {
      const target = resolveRef(schema.$ref, rootSchema)
      if (target !== null) {
        const nextStack = new Set(refStack)
        nextStack.add(schema.$ref)
        validateNode(value, target, rootSchema, pathStr, errors, nextStack)
      }
    }
  }

  // `const`
  if (Object.hasOwn(schema, 'const')) {
    if (!deepEqual(value, schema.const)) {
      errors.push({
        path: pathStr,
        message: `must equal ${JSON.stringify(schema.const)}`,
        expected: JSON.stringify(schema.const),
        actual: JSON.stringify(value),
      })
      return
    }
  }

  // `enum`
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => deepEqual(value, candidate))
    if (!matched) {
      errors.push({
        path: pathStr,
        message: `must be one of ${JSON.stringify(schema.enum)}`,
        expected: JSON.stringify(schema.enum),
        actual: JSON.stringify(value),
      })
      return
    }
  }

  // `type`
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type]
    const ok = allowedTypes.some((t) => matchesSingleType(value, t))
    if (!ok) {
      errors.push({
        path: pathStr,
        message: `expected type ${allowedTypes.join(' | ')}${schema.nullable ? ' | null' : ''}, got ${typeOfValue(value)}`,
        expected: allowedTypes.join(' | '),
        actual: typeOfValue(value),
      })
      return
    }
  }

  // `allOf`
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      validateNode(value, branch, rootSchema, pathStr, errors, refStack)
    }
  }

  // `anyOf`
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let anyPassed = false
    let bestBranchErrors = null
    for (const branch of schema.anyOf) {
      const subErrors = []
      validateNode(value, branch, rootSchema, pathStr, subErrors, refStack)
      if (subErrors.length === 0) {
        anyPassed = true
        break
      }
      if (!bestBranchErrors || subErrors.length < bestBranchErrors.length) {
        bestBranchErrors = subErrors
      }
    }
    if (!anyPassed) {
      errors.push({
        path: pathStr,
        message: `does not match any allowed schema variant${bestBranchErrors?.[0]?.message ? ` (${bestBranchErrors[0].message})` : ''}`,
        actual: typeOfValue(value),
      })
      return
    }
  }

  // `oneOf`
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let passedCount = 0
    let bestBranchErrors = null
    for (const branch of schema.oneOf) {
      const subErrors = []
      validateNode(value, branch, rootSchema, pathStr, subErrors, refStack)
      if (subErrors.length === 0) {
        passedCount++
      } else if (!bestBranchErrors || subErrors.length < bestBranchErrors.length) {
        bestBranchErrors = subErrors
      }
    }
    if (passedCount !== 1) {
      errors.push({
        path: pathStr,
        message:
          passedCount === 0
            ? `must match exactly one schema variant${bestBranchErrors?.[0]?.message ? ` (${bestBranchErrors[0].message})` : ''}`
            : `matched ${passedCount} oneOf variants, expected exactly 1`,
        actual: typeOfValue(value),
      })
      return
    }
  }

  // String constraints
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({
        path: pathStr,
        message: `string length ${value.length} is less than minLength ${schema.minLength}`,
      })
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({
        path: pathStr,
        message: `string length ${value.length} exceeds maxLength ${schema.maxLength}`,
      })
    }
    if (typeof schema.pattern === 'string') {
      const re = compileSafeRegex(schema.pattern)
      if (re && !re.test(value)) {
        errors.push({
          path: pathStr,
          message: `must match pattern /${schema.pattern}/`,
        })
      }
    }
  }

  // Numeric constraints
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path: pathStr, message: `must be >= ${schema.minimum} (got ${value})` })
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path: pathStr, message: `must be <= ${schema.maximum} (got ${value})` })
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push({ path: pathStr, message: `must be > ${schema.exclusiveMinimum} (got ${value})` })
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push({ path: pathStr, message: `must be < ${schema.exclusiveMaximum} (got ${value})` })
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0 && !isMultipleOf(value, schema.multipleOf)) {
      errors.push({ path: pathStr, message: `must be a multiple of ${schema.multipleOf} (got ${value})` })
    }
  }

  // Array constraints
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: pathStr, message: `array must have at least ${schema.minItems} item(s)` })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: pathStr, message: `array must have at most ${schema.maxItems} item(s)` })
    }
    if (schema.uniqueItems === true) {
      const seenPrimitives = new Set()
      const seenComposites = []
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (item === null || typeof item !== 'object') {
          const key = typeof item === 'number' && item === 0 ? 'number:0' : `${typeof item}:${String(item)}`
          if (seenPrimitives.has(key)) {
            errors.push({ path: pathStr, message: `array items must be unique (duplicate at index ${i})` })
            break
          }
          seenPrimitives.add(key)
        } else {
          if (seenComposites.some((prev) => deepEqual(prev, item))) {
            errors.push({ path: pathStr, message: `array items must be unique (duplicate at index ${i})` })
            break
          }
          seenComposites.push(item)
        }
      }
    }
    if (Array.isArray(schema.prefixItems)) {
      for (let i = 0; i < Math.min(value.length, schema.prefixItems.length); i++) {
        validateNode(value[i], schema.prefixItems[i], rootSchema, `${pathStr}[${i}]`, errors, refStack)
      }
    }
    if (typeof schema.items === 'boolean' || isPlainObject(schema.items)) {
      const startIdx = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0
      for (let i = startIdx; i < value.length; i++) {
        validateNode(value[i], schema.items, rootSchema, `${pathStr}[${i}]`, errors, refStack)
      }
    } else if (Array.isArray(schema.items)) {
      for (let i = 0; i < Math.min(value.length, schema.items.length); i++) {
        validateNode(value[i], schema.items[i], rootSchema, `${pathStr}[${i}]`, errors, refStack)
      }
    }
  }

  // Object constraints
  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : {}
    const patternEntries = []
    if (isPlainObject(schema.patternProperties)) {
      for (const [pat, subschema] of Object.entries(schema.patternProperties)) {
        const re = compileSafeRegex(pat)
        if (re) patternEntries.push([re, subschema])
      }
    }

    const propCount = Object.keys(value).length
    if (typeof schema.minProperties === 'number' && propCount < schema.minProperties) {
      errors.push({ path: pathStr, message: `object must have at least ${schema.minProperties} property(ies)` })
    }
    if (typeof schema.maxProperties === 'number' && propCount > schema.maxProperties) {
      errors.push({ path: pathStr, message: `object must have at most ${schema.maxProperties} property(ies)` })
    }

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push({
            path: pathStr === '$' ? `$.${reqKey}` : `${pathStr}.${reqKey}`,
            message: `missing required property "${reqKey}"`,
            expected: 'required',
          })
        }
      }
    }

    for (const [key, propVal] of Object.entries(value)) {
      const childPath = pathStr === '$' ? `$.${key}` : `${pathStr}.${key}`
      const hasExplicitProp = Object.hasOwn(props, key)
      if (hasExplicitProp) {
        validateNode(propVal, props[key], rootSchema, childPath, errors, refStack)
      }
      let matchedPattern = false
      for (const [re, subschema] of patternEntries) {
        if (re.test(key)) {
          matchedPattern = true
          validateNode(propVal, subschema, rootSchema, childPath, errors, refStack)
        }
      }
      if (!hasExplicitProp && !matchedPattern) {
        if (schema.additionalProperties === false) {
          errors.push({
            path: childPath,
            message: `unknown property "${key}" is not allowed`,
          })
        } else if (typeof schema.additionalProperties === 'boolean' || isPlainObject(schema.additionalProperties)) {
          validateNode(propVal, schema.additionalProperties, rootSchema, childPath, errors, refStack)
        }
      }
    }
  }
}

/**
 * Validate `args` against a JSON Schema.
 *
 * @param {unknown} args
 * @param {object | boolean} schema
 * @returns {{ valid: boolean, errors: Array<{ path: string, message: string, expected?: string, actual?: string }> }}
 */
export function validateArguments(args, schema) {
  if (schema === false) {
    return {
      valid: false,
      errors: [{ path: '$', message: 'value is disallowed by schema (false)' }],
    }
  }
  if (!isPlainObject(schema)) {
    return { valid: true, errors: [] }
  }
  const errors = []
  validateNode(args, schema, schema, '$', errors, new Set())
  return {
    valid: errors.length === 0,
    errors,
  }
}

/**
 * Build a self-correcting MCP `CallToolResult` (`isError: true`) containing
 * exact validation errors AND the tool's compact schema so the model fixes
 * its arguments in a single turn without re-calling `search_tools`.
 */
export function formatValidationErrorResult({ server, tool, schema, errors }) {
  const compact = compactSchema(schema, { detail: 'compact' })
  const payload = {
    error: 'VALIDATION_ERROR',
    server,
    tool,
    message: `Invalid arguments for ${server}:${tool}. Fix the fields below and retry.`,
    issues: errors,
    inputSchema: compact,
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  }
}
