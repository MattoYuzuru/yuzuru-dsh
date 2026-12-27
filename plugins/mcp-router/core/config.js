/**
 * Configuration loader, zero-dependency YAML/JSON parser, scrubbed child env
 * builder, and safe `headersCommand` resolver for `@local/dsh-mcp-router`.
 *
 * Supports `~/.dsh/mcp-router.json` (canonical) and `~/.dsh/mcp-router.yml`/`.yaml`.
 * Zero external runtime dependencies (Node 24+ built-ins only).
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_CONFIG_JSON_PATH = path.join(homedir(), '.dsh', 'mcp-router.json')
export const DEFAULT_CONFIG_YML_PATH = path.join(homedir(), '.dsh', 'mcp-router.yml')
export const DEFAULT_CONFIG_YAML_PATH = path.join(homedir(), '.dsh', 'mcp-router.yaml')
export const DEFAULT_CACHE_PATH = path.join(homedir(), '.dsh', 'cache', 'mcp-router', 'schemas.json')
export const DEFAULT_CONTROL_PATH = path.join(homedir(), '.dsh', 'cache', 'mcp-router', 'control.json')

export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
export const DEFAULT_CALL_TIMEOUT_MS = 120_000
export const DEFAULT_HEADERS_CMD_TIMEOUT_MS = 5_000

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const SCRUBBED_ENV_NAME_RE =
  /^(?:DSH_|ELECTRON_)|(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_PRIVATE_KEY|_CREDENTIAL|_CREDENTIALS|_AUTH_TOKEN|_ACCESS_KEY|_SECRET_KEY)$/i

const EXPLICIT_SCRUBBED_ENV = new Set([
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'ZAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'MOONSHOT_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
])

/** Expand leading `~` to the user's home directory. */
export function expandHome(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homedir(), filePath.slice(2))
  }
  return filePath
}

/**
 * Build a scrubbed environment for spawned stdio MCP child processes,
 * mirroring DSH's `scrubbedParentEnv` hygiene plus explicit server `env`.
 */
export function buildChildEnv(extraEnv = {}, parentEnv = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(parentEnv ?? {})) {
    if (value === undefined || FORBIDDEN_KEYS.has(key)) continue
    if (EXPLICIT_SCRUBBED_ENV.has(key)) continue
    if (SCRUBBED_ENV_NAME_RE.test(key)) continue
    out[key] = String(value)
  }
  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined || value === null || FORBIDDEN_KEYS.has(key)) continue
      out[key] = String(value)
    }
  }
  return out
}

/**
 * Resolve dynamic HTTP headers safely via async `execFile` with an explicit argv array.
 * NEVER uses a shell (`shell: false`).
 *
 * @param {string | string[]} headersCommand
 * @param {{ timeoutMs?: number, cwd?: string, env?: Record<string, string>, signal?: AbortSignal }} [options]
 * @returns {Promise<Record<string, string>>}
 */
export async function resolveHeadersCommand(headersCommand, options = {}) {
  let command
  let args = []

  if (typeof headersCommand === 'string') {
    command = expandHome(headersCommand.trim())
  } else if (Array.isArray(headersCommand) && headersCommand.length > 0) {
    command = expandHome(String(headersCommand[0] ?? '').trim())
    args = headersCommand.slice(1).map((a) => String(a))
  } else {
    throw new Error('headersCommand must be a non-empty string or argv string array')
  }

  if (!command || command.includes('\0')) {
    throw new Error('headersCommand executable path is invalid')
  }
  for (const arg of args) {
    if (arg.includes('\0')) {
      throw new Error('headersCommand argument contains NUL byte')
    }
  }

  const timeout =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : DEFAULT_HEADERS_CMD_TIMEOUT_MS

  const { stdout } = await execFileAsync(command, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 1024 * 1024,
    shell: false,
    ...(options.cwd ? { cwd: expandHome(options.cwd) } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })

  let parsed
  try {
    parsed = JSON.parse(String(stdout ?? '').trim())
  } catch (err) {
    throw new Error(`headersCommand "${command}" did not emit valid JSON: ${err.message}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`headersCommand "${command}" must return a JSON object of string headers`)
  }

  const headers = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    if (typeof v !== 'string') {
      throw new Error(`headersCommand "${command}" header "${k}" must be a string`)
    }
    headers[k] = v
  }
  return headers
}

// ---------------------------------------------------------------------------
// Zero-dependency YAML subset parser (handles objects, arrays, flow syntax,
// quoted strings, comments, numbers, booleans, nulls, and block scalars).
// ---------------------------------------------------------------------------

function stripInlineComment(raw) {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inDouble) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") {
        i++
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
    } else if (ch === "'") {
      inSingle = true
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd()
    }
  }
  return raw.trimEnd()
}

function splitTopLevel(str, delimiter = ',') {
  const parts = []
  let current = ''
  let depthBracket = 0
  let depthBrace = 0
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (inDouble) {
      current += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      current += ch
      if (ch === "'" && str[i + 1] === "'") {
        current += str[++i]
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }
    if (ch === '"') {
      inDouble = true
      current += ch
    } else if (ch === "'") {
      inSingle = true
      current += ch
    } else if (ch === '[') {
      depthBracket++
      current += ch
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1)
      current += ch
    } else if (ch === '{') {
      depthBrace++
      current += ch
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1)
      current += ch
    } else if (ch === delimiter && depthBracket === 0 && depthBrace === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim() !== '' || parts.length > 0) {
    parts.push(current)
  }
  return parts
}

function findUnquotedColon(str) {
  let inSingle = false
  let inDouble = false
  let escaped = false
  let depthBracket = 0
  let depthBrace = 0

  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'" && str[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '[') depthBracket++
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '{') depthBrace++
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (
      ch === ':' &&
      depthBracket === 0 &&
      depthBrace === 0 &&
      (i + 1 === str.length || /\s/.test(str[i + 1]))
    ) {
      return i
    }
  }
  return -1
}

function parseYamlScalar(raw) {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false

  // Tagged JS scalar (used in cordis.patch.yml; preserved safely as tagged object without eval!)
  if (s.startsWith('!!js ')) {
    const inner = parseYamlScalar(s.slice(5))
    return { __yamlTag: '!!js', source: typeof inner === 'string' ? inner : String(inner ?? '') }
  }

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1)
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevel(inner, ',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map(parseYamlScalar)
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const obj = {}
    for (const part of splitTopLevel(inner, ',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const colonIdx = findUnquotedColon(trimmed)
      if (colonIdx === -1) continue
      const key = String(parseYamlScalar(trimmed.slice(0, colonIdx)))
      if (FORBIDDEN_KEYS.has(key)) continue
      obj[key] = parseYamlScalar(trimmed.slice(colonIdx + 1))
    }
    return obj
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    const num = Number(s)
    if (Number.isFinite(num)) return num
  }
  return s
}

/**
 * Join double-quoted multiline YAML scalars (like `!!js "line1\\\n  line2"`).
 */
function preprocessYamlLines(text) {
  const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const joined = []
  let i = 0
  while (i < rawLines.length) {
    let line = rawLines[i]
    // Detect unclosed double quote with YAML line-continuation backslash or wrapped quoted string
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('#') && hasUnclosedDoubleQuote(line)) {
      let acc = line
      while (i + 1 < rawLines.length && hasUnclosedDoubleQuote(acc)) {
        i++
        const nextLine = rawLines[i]
        if (acc.endsWith('\\')) {
          acc = acc.slice(0, -1) + nextLine.trimStart()
        } else {
          acc = `${acc} ${nextLine.trimStart()}`
        }
      }
      line = acc
    }
    joined.push(line)
    i++
  }

  const out = []
  for (let idx = 0; idx < joined.length; idx++) {
    const raw = joined[idx]
    const indent = raw.match(/^[ ]*/)[0].length
    const stripped = stripInlineComment(raw.slice(indent))
    if (!stripped.trim()) continue
    out.push({ indent, text: stripped.trim(), raw, lineNo: idx + 1 })
  }
  return out
}

function hasUnclosedDoubleQuote(line) {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'" && line[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
  }
  return inDouble
}

/**
 * Clean zero-dependency YAML parser for `mcp-router.yml` and `cordis.patch.yml`.
 */
export function parseSimpleYaml(text) {
  const lines = preprocessYamlLines(text)
  if (lines.length === 0) return {}

  const parseBlock = (startIdx, minIndent) => {
    if (startIdx >= lines.length) return [null, startIdx]
    const first = lines[startIdx]
    if (first.indent < minIndent) return [null, startIdx]

    const isSeq = first.text === '-' || first.text.startsWith('- ')
    if (isSeq) {
      return parseSequence(startIdx, first.indent)
    }
    return parseMapping(startIdx, first.indent)
  }

  const parseSequence = (startIdx, seqIndent) => {
    const arr = []
    let i = startIdx
    while (i < lines.length) {
      const line = lines[i]
      if (line.indent < seqIndent) break
      if (line.indent > seqIndent) break
      if (!(line.text === '-' || line.text.startsWith('- '))) break

      const rest = line.text === '-' ? '' : line.text.slice(2).trim()
      if (!rest) {
        const [val, nextIdx] = parseBlock(i + 1, seqIndent + 1)
        arr.push(val)
        i = nextIdx
        continue
      }

      const colonIdx = findUnquotedColon(rest)
      if (colonIdx !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
        // Inline mapping starting on the `- ` line (e.g. `- id: mcp-telegram`)
        const itemObj = {}
        const key = String(parseYamlScalar(rest.slice(0, colonIdx)))
        const valRaw = rest.slice(colonIdx + 1).trim()
        const entryIndent = seqIndent + 2
        if (valRaw === '' || valRaw === '|' || valRaw === '>') {
          const [nestedVal, nextIdx] =
            valRaw === '|' || valRaw === '>'
              ? parseBlockScalar(i + 1, entryIndent, valRaw)
              : parseBlock(i + 1, entryIndent)
          if (!FORBIDDEN_KEYS.has(key)) itemObj[key] = nestedVal
          i = nextIdx
        } else {
          if (!FORBIDDEN_KEYS.has(key)) itemObj[key] = parseYamlScalar(valRaw)
          i++
        }
        // Parse sibling keys at `>= entryIndent`
        if (i < lines.length && lines[i].indent >= entryIndent) {
          const [restMap, nextIdx] = parseMapping(i, lines[i].indent)
          if (restMap && typeof restMap === 'object' && !Array.isArray(restMap)) {
            for (const [mk, mv] of Object.entries(restMap)) {
              if (!FORBIDDEN_KEYS.has(mk)) itemObj[mk] = mv
            }
          }
          i = nextIdx
        }
        arr.push(itemObj)
        continue
      }

      arr.push(parseYamlScalar(rest))
      i++
    }
    return [arr, i]
  }

  const parseBlockScalar = (startIdx, minIndent, style) => {
    const collected = []
    let i = startIdx
    let baseIndent = null
    while (i < lines.length) {
      const line = lines[i]
      if (line.indent < minIndent) break
      if (baseIndent === null) baseIndent = line.indent
      collected.push(line.raw.slice(Math.min(baseIndent, line.indent)))
      i++
    }
    const textVal = style === '>' ? collected.join(' ') : collected.join('\n')
    return [textVal, i]
  }

  const parseMapping = (startIdx, mapIndent) => {
    const obj = {}
    let i = startIdx
    while (i < lines.length) {
      const line = lines[i]
      if (line.indent < mapIndent) break
      if (line.indent > mapIndent) break
      if (line.text === '-' || line.text.startsWith('- ')) break

      const colonIdx = findUnquotedColon(line.text)
      if (colonIdx === -1) {
        i++
        continue
      }
      const key = String(parseYamlScalar(line.text.slice(0, colonIdx)))
      const valRaw = line.text.slice(colonIdx + 1).trim()
      if (valRaw === '|' || valRaw === '>') {
        const [scalarVal, nextIdx] = parseBlockScalar(i + 1, mapIndent + 1, valRaw)
        if (!FORBIDDEN_KEYS.has(key)) obj[key] = scalarVal
        i = nextIdx
        continue
      }
      if (valRaw === '') {
        if (i + 1 < lines.length && lines[i + 1].indent >= mapIndent) {
          const nextLine = lines[i + 1]
          const isIndentedChild = nextLine.indent > mapIndent
          const isSameIndentSeq =
            nextLine.indent === mapIndent && (nextLine.text === '-' || nextLine.text.startsWith('- '))
          if (isIndentedChild || isSameIndentSeq) {
            const [nestedVal, nextIdx] = parseBlock(i + 1, nextLine.indent)
            if (!FORBIDDEN_KEYS.has(key)) obj[key] = nestedVal
            i = nextIdx
            continue
          }
        }
        if (!FORBIDDEN_KEYS.has(key)) obj[key] = null
        i++
        continue
      }
      if (!FORBIDDEN_KEYS.has(key)) obj[key] = parseYamlScalar(valRaw)
      i++
    }
    return [obj, i]
  }

  const [root] = parseBlock(0, 0)
  return root ?? {}
}

/**
 * Parse a JSON or YAML config string. Optionally uses the `yaml` package if
 * installed and the input is YAML, otherwise falls back cleanly to `parseSimpleYaml`.
 */
export async function parseConfigText(rawText, filePath = '') {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) return {}
  const ext = path.extname(String(filePath ?? '')).toLowerCase()

  if (ext === '.json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch (jsonErr) {
      if (ext === '.json') {
        throw new Error(`Failed to parse JSON config (${filePath || '<inline>'}): ${jsonErr.message}`)
      }
    }
  }

  try {
    const yamlMod = await import('yaml')
    if (typeof yamlMod?.parse === 'function') {
      return yamlMod.parse(trimmed) ?? {}
    }
  } catch {
    // Zero-dep fallback when `yaml` package is not installed.
  }

  return parseSimpleYaml(trimmed)
}

/** Synchronous version of `parseConfigText` (JSON + zero-dep YAML subset). */
export function parseConfigTextSync(rawText, filePath = '') {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) return {}
  const ext = path.extname(String(filePath ?? '')).toLowerCase()
  if (ext === '.json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch (jsonErr) {
      if (ext === '.json') {
        throw new Error(`Failed to parse JSON config (${filePath || '<inline>'}): ${jsonErr.message}`)
      }
    }
  }
  return parseSimpleYaml(trimmed)
}

function normalizePositiveInt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value)
  }
  return fallback
}

function normalizeServerEntry(name, raw, defaults) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Server "${name}" config must be an object`)
  }
  const serverName = String(raw.name ?? name).trim()
  if (!serverName || FORBIDDEN_KEYS.has(serverName)) {
    throw new Error(`Invalid server name: ${JSON.stringify(name)}`)
  }

  const inferredTransport =
    typeof raw.transport === 'string' && raw.transport.trim()
      ? raw.transport.trim().toLowerCase()
      : raw.url
        ? 'streamable-http'
        : 'stdio'

  if (inferredTransport !== 'stdio' && inferredTransport !== 'streamable-http') {
    throw new Error(`Server "${serverName}" has unsupported transport "${inferredTransport}"`)
  }

  const disabled = Boolean(raw.disabled)
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().toLowerCase() : 'general'
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))]
    : []
  const rawAliases = Array.isArray(raw.searchAliases)
    ? raw.searchAliases
    : Array.isArray(raw.aliases)
      ? raw.aliases
      : []
  const searchAliases = [...new Set(rawAliases.map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))]
  const readOnlyHint = typeof raw.readOnlyHint === 'boolean' ? raw.readOnlyHint : undefined

  const base = {
    name: serverName,
    transport: inferredTransport,
    description,
    category,
    tags,
    searchAliases,
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    idleTtlMs: normalizePositiveInt(raw.idleTtlMs, defaults.idleTtlMs),
    connectTimeoutMs: normalizePositiveInt(raw.connectTimeoutMs, defaults.connectTimeoutMs),
    callTimeoutMs: normalizePositiveInt(raw.callTimeoutMs, defaults.callTimeoutMs),
    disabled,
  }

  if (inferredTransport === 'stdio') {
    const command = typeof raw.command === 'string' ? expandHome(raw.command.trim()) : ''
    if (!disabled && !command) {
      throw new Error(`Stdio server "${serverName}" requires a non-empty command`)
    }
    const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : []
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? expandHome(raw.cwd.trim()) : undefined
    const env = {}
    if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env)) {
        if (FORBIDDEN_KEYS.has(k) || v === undefined || v === null) continue
        env[k] = String(v)
      }
    }
    return { ...base, command, args, ...(cwd ? { cwd } : {}), env }
  }

  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  if (!disabled && !url) {
    throw new Error(`Streamable-HTTP server "${serverName}" requires a non-empty url`)
  }
  const headers = {}
  if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
    for (const [k, v] of Object.entries(raw.headers)) {
      if (FORBIDDEN_KEYS.has(k) || v === undefined || v === null) continue
      headers[k] = String(v)
    }
  }
  let headersCommand = null
  if (typeof raw.headersCommand === 'string' && raw.headersCommand.trim()) {
    headersCommand = [expandHome(raw.headersCommand.trim())]
  } else if (Array.isArray(raw.headersCommand) && raw.headersCommand.length > 0) {
    headersCommand = raw.headersCommand.map((item, idx) =>
      idx === 0 ? expandHome(String(item).trim()) : String(item),
    )
  }
  const headersCommandTimeoutMs = normalizePositiveInt(
    raw.headersCommandTimeoutMs,
    DEFAULT_HEADERS_CMD_TIMEOUT_MS,
  )

  return {
    ...base,
    url,
    headers,
    ...(headersCommand ? { headersCommand } : {}),
    headersCommandTimeoutMs,
  }
}

/**
 * Normalize raw parsed config object into the canonical router config structure.
 */
export function normalizeRouterConfig(raw = {}, overrides = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const idleTtlMs = normalizePositiveInt(overrides.idleTtlMs ?? src.idleTtlMs, DEFAULT_IDLE_TTL_MS)
  const connectTimeoutMs = normalizePositiveInt(
    overrides.connectTimeoutMs ?? src.connectTimeoutMs,
    DEFAULT_CONNECT_TIMEOUT_MS,
  )
  const callTimeoutMs = normalizePositiveInt(
    overrides.callTimeoutMs ?? src.callTimeoutMs,
    DEFAULT_CALL_TIMEOUT_MS,
  )

  const defaults = { idleTtlMs, connectTimeoutMs, callTimeoutMs }
  const servers = {}

  if (Array.isArray(src.servers)) {
    for (const item of src.servers) {
      if (!item || typeof item !== 'object') continue
      const name = String(item.name ?? item.serverName ?? '').trim()
      if (!name) continue
      servers[name] = normalizeServerEntry(name, item, defaults)
    }
  } else if (src.servers && typeof src.servers === 'object') {
    for (const [name, entry] of Object.entries(src.servers)) {
      if (FORBIDDEN_KEYS.has(name)) continue
      servers[name] = normalizeServerEntry(name, entry, defaults)
    }
  }

  const rawControl = src.controlServer && typeof src.controlServer === 'object' ? src.controlServer : {}
  const controlServer = {
    enabled:
      overrides.controlServerEnabled !== undefined
        ? Boolean(overrides.controlServerEnabled)
        : rawControl.enabled !== false,
    host: '127.0.0.1',
    port:
      overrides.controlPort !== undefined
        ? Math.max(0, Math.trunc(Number(overrides.controlPort) || 0))
        : Math.max(0, Math.trunc(Number(rawControl.port) || 0)),
  }

  return {
    version: 1,
    cachePath: expandHome(overrides.cachePath ?? src.cachePath ?? DEFAULT_CACHE_PATH),
    controlPath: expandHome(overrides.controlPath ?? src.controlPath ?? DEFAULT_CONTROL_PATH),
    idleTtlMs,
    connectTimeoutMs,
    callTimeoutMs,
    controlServer,
    servers,
  }
}

/**
 * Resolve the config path on disk according to explicit flag -> env -> canonical defaults.
 */
export function resolveConfigPath(explicitPath = null, env = process.env) {
  if (explicitPath) return expandHome(explicitPath)
  if (env?.DSH_MCP_ROUTER_CONFIG) return expandHome(env.DSH_MCP_ROUTER_CONFIG)
  for (const candidate of [DEFAULT_CONFIG_JSON_PATH, DEFAULT_CONFIG_YML_PATH, DEFAULT_CONFIG_YAML_PATH]) {
    if (fs.existsSync(candidate)) return candidate
  }
  return DEFAULT_CONFIG_JSON_PATH
}

/**
 * Load and normalize the router configuration from disk.
 * Returns an empty-servers default config if no config file exists yet.
 */
export async function loadRouterConfig(options = {}) {
  const configPath = resolveConfigPath(options.configPath ?? null, options.env ?? process.env)
  if (!fs.existsSync(configPath)) {
    return {
      configPath,
      exists: false,
      config: normalizeRouterConfig({}, options),
    }
  }
  const rawText = await fs.promises.readFile(configPath, 'utf8')
  const parsed = await parseConfigText(rawText, configPath)
  return {
    configPath,
    exists: true,
    config: normalizeRouterConfig(parsed, options),
  }
}

/**
 * Watch a `mcp-router.json`/`.yml` file (or its parent directory for atomic renames)
 * and invoke `onReload({ configPath, exists, config })` whenever contents change.
 * Timers and watchers are `.unref()`'d so they never block process exit.
 */
export function watchRouterConfig(configPath, onReload, options = {}) {
  const targetPath = resolveConfigPath(configPath ?? null, options.env ?? process.env)
  const dirPath = path.dirname(targetPath)
  const baseName = path.basename(targetPath)
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 20 ? options.debounceMs : 120
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 100 ? options.pollIntervalMs : 1500

  let closed = false
  let debounceTimer = null
  let pollTimer = null
  let dirWatcher = null
  let inFlight = false
  let rerunQueued = false
  let lastSnapshotKey = ''

  const computeKey = async () => {
    try {
      const st = await fs.promises.stat(targetPath)
      return `1:${st.ino}:${st.size}:${st.mtimeMs}`
    } catch {
      return '0'
    }
  }

  const runCheck = async () => {
    if (closed) return
    if (inFlight) {
      rerunQueued = true
      return
    }
    inFlight = true
    try {
      const key = await computeKey()
      if (key !== lastSnapshotKey) {
        lastSnapshotKey = key
        const loaded = await loadRouterConfig({ ...options, configPath: targetPath })
        if (!closed) {
          await onReload?.(loaded)
        }
      }
    } catch (err) {
      options.onError?.(err)
    } finally {
      inFlight = false
      if (rerunQueued && !closed) {
        rerunQueued = false
        scheduleCheck()
      }
    }
  }

  const scheduleCheck = () => {
    if (closed) return
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void runCheck()
    }, debounceMs)
    debounceTimer.unref?.()
  }

  void computeKey().then((k) => {
    if (!closed && !lastSnapshotKey) lastSnapshotKey = k
  })

  try {
    if (fs.existsSync(dirPath)) {
      dirWatcher = fs.watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (!filename || filename === baseName) {
          scheduleCheck()
        }
      })
      dirWatcher.unref?.()
    }
  } catch {
    // Directory watch optional; fallback polling handles environments without fs.watch.
  }

  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (!closed) void runCheck()
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  return {
    configPath: targetPath,
    triggerCheck: () => runCheck(),
    close() {
      if (closed) return
      closed = true
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      try {
        dirWatcher?.close?.()
      } catch {}
      dirWatcher = null
    },
  }
}
