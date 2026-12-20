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
  return isPlainObject(cursor) ? cursor : null
}

function validateNode(value, schema, rootSchema, pathStr, errors, refStack) {
  if (!isPlainObject(schema)) return

  // `nullable: true` permits `null` cleanly (checked BEFORE `$ref` so `{ $ref, nullable: true }` accepts null)
  if (value === null && schema.nullable === true) {
    return
  }

  // Resolve `$ref` with cycle guard
  if (typeof schema.$ref === 'string') {
    if (!refStack.has(schema.$ref)) {
      const target = resolveRef(schema.$ref, rootSchema)
      if (target) {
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
      try {
        const re = new RegExp(schema.pattern)
        if (!re.test(value)) {
          errors.push({
            path: pathStr,
            message: `must match pattern /${schema.pattern}/`,
          })
        }
      } catch {
        // Ignore invalid upstream regex patterns.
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
  }

  // Array constraints
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: pathStr, message: `array must have at least ${schema.minItems} item(s)` })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: pathStr, message: `array must have at most ${schema.maxItems} item(s)` })
    }
    if (Array.isArray(schema.prefixItems)) {
      for (let i = 0; i < Math.min(value.length, schema.prefixItems.length); i++) {
        validateNode(value[i], schema.prefixItems[i], rootSchema, `${pathStr}[${i}]`, errors, refStack)
      }
    }
    if (isPlainObject(schema.items)) {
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
      if (Object.hasOwn(props, key)) {
        validateNode(propVal, props[key], rootSchema, childPath, errors, refStack)
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: childPath,
          message: `unknown property "${key}" is not allowed`,
        })
      } else if (isPlainObject(schema.additionalProperties)) {
        validateNode(propVal, schema.additionalProperties, rootSchema, childPath, errors, refStack)
      }
    }
  }
}

/**
 * Validate `args` against a JSON Schema.
 *
 * @param {unknown} args
 * @param {object} schema
 * @returns {{ valid: boolean, errors: Array<{ path: string, message: string, expected?: string, actual?: string }> }}
 */
export function validateArguments(args, schema) {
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
