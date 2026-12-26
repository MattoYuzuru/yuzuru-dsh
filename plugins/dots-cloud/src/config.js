/**
 * Portable runtime configuration loader for dsh-dots-cloud.
 *
 * Supports a JSON config file or the small YAML subset used by `config/dots.yaml`
 * (nested mappings, block sequences, quoted/plain scalars, booleans, numbers, null,
 * inline arrays, comments) without any third-party dependency.
 *
 * Precedence: explicit environment variable > config file > safe portable defaults.
 * Secrets are NEVER stored in the config file; they come from VaultBroker.
 */

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'config', 'dots.yaml')

export const DEFAULT_CONFIG = Object.freeze({
  server: {
    host: '127.0.0.1',
    port: 3840,
    shutdownTimeoutMs: 1800,
    nodeId: 'cloud',
    timezone: 'UTC',
  },
  telegram: {
    mode: 'mac_bridge',
    mcpUrl: '',
    targetChatId: 'me',
    pollIntervalMs: 5000,
    commandPrefix: '/',
    allowedSenderIds: [],
  },
  telegramRemote: {
    enabled: false,
    ownerId: '',
    routeIds: [],
  },
  llm: {
    routingPolicy: 'subscription_first',
    allowCashFallback: false,
    dailyCashBudgetUsd: 1.5,
  },
  steel: {
    enabled: false,
    baseUrl: 'http://127.0.0.1:3000',
    maxSessions: 2,
    sessionTimeoutMs: 180000,
    requestTimeoutMs: 30000,
  },
  atc: {
    maxL2PerHour: 2,
    maxL1SerendipityPerDay: 1,
    baseDismissBackoffMs: 900000,
    deepFocusBlockNonP0: true,
    euThresholdL1: 0.15,
    euThresholdL2: 0.45,
  },
  dreamer: {
    enabled: true,
    scheduleHourLocal: 3,
    scheduleMinuteLocal: 0,
    nremBudgetShare: 0.75,
    remBudgetShare: 0.25,
    maxMorningPostcards: 2,
  },
  sync: {
    maxBatchSize: 500,
  },
})

function stripInlineComment(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith('#')) return ''
  let quote = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'" && s[i + 1] === "'") { i += 1; continue }
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim()
    }
  }
  return s
}

function unquote(val) {
  const s = String(val ?? '').trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

function findKeyColon(line) {
  if (!line) return -1
  if (line.startsWith('"') || line.startsWith("'")) {
    const quote = line[0]
    for (let i = 1; i < line.length; i++) {
      if (quote === '"' && line[i] === '\\') {
        i += 1
        continue
      }
      if (quote === "'" && line[i] === "'" && line[i + 1] === "'") {
        i += 1
        continue
      }
      if (line[i] === quote) {
        let j = i + 1
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1
        return line[j] === ':' ? j : -1
      }
    }
    return -1
  }
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ':' && (i + 1 === line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
      return i
    }
  }
  return -1
}

function splitFlowArray(inner) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const ch of inner) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote === '"' && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ',') {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '' || parts.length > 0) parts.push(current.trim())
  return parts.filter(p => p !== '')
}

function parseScalar(raw) {
  const cleaned = stripInlineComment(raw).trim()
  if (cleaned === '') return null
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  if (cleaned === 'null' || cleaned === '~') return null
  if (cleaned === '[]') return []
  if (cleaned === '{}') return {}
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return splitFlowArray(cleaned.slice(1, -1)).map(parseScalar)
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned)
    if (Number.isFinite(num)) return num
  }
  return unquote(cleaned)
}

/**
 * Parse the constrained YAML subset used by `config/dots.yaml`.
 */
export function parseConfigYaml(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }

  const lines = trimmed.split(/\r?\n/)
  const significant = []
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const stripped = stripInlineComment(raw)
    if (!stripped) continue
    const indent = raw.search(/\S/)
    significant.push({ line: i, indent, content: stripped.trim() })
  }

  let idx = 0
  const parseBlock = (indent) => {
    if (idx >= significant.length) return null
    const first = significant[idx]
    return first.content === '-' || first.content.startsWith('- ') ? parseSeq(indent) : parseMap(indent)
  }
  const parseMap = (indent) => {
    const obj = {}
    while (idx < significant.length) {
      const item = significant[idx]
      if (item.indent < indent) break
      if (item.indent > indent) {
        idx += 1
        continue
      }
      if (item.content === '-' || item.content.startsWith('- ')) break
      const colonIdx = findKeyColon(item.content)
      if (colonIdx <= 0) {
        idx += 1
        continue
      }
      const key = unquote(item.content.slice(0, colonIdx).trim())
      const rest = item.content.slice(colonIdx + 1).trim()
      idx += 1
      if (rest === '') {
        if (idx < significant.length && significant[idx].indent > indent) {
          obj[key] = parseBlock(significant[idx].indent)
        } else {
          obj[key] = null
        }
      } else {
        obj[key] = parseScalar(rest)
      }
    }
    return obj
  }
  const parseSeq = (indent) => {
    const arr = []
    while (idx < significant.length) {
      const item = significant[idx]
      if (item.indent < indent) break
      if (item.indent > indent) {
        idx += 1
        continue
      }
      if (!(item.content === '-' || item.content.startsWith('- '))) break
      const rest = item.content === '-' ? '' : item.content.slice(2).trim()
      idx += 1
      if (rest === '') {
        if (idx < significant.length && significant[idx].indent > indent) {
          arr.push(parseBlock(significant[idx].indent))
        } else {
          arr.push(null)
        }
        continue
      }
      const colonIdx = findKeyColon(rest)
      if (colonIdx > 0) {
        const obj = {}
        const key = unquote(rest.slice(0, colonIdx).trim())
        const valRest = rest.slice(colonIdx + 1).trim()
        if (valRest === '') {
          if (idx < significant.length && significant[idx].indent > indent + 2) {
            obj[key] = parseBlock(significant[idx].indent)
          } else {
            obj[key] = null
          }
        } else {
          obj[key] = parseScalar(valRest)
        }
        if (idx < significant.length && significant[idx].indent > indent) {
          const childIndent = significant[idx].indent
          if (!(significant[idx].content === '-' || significant[idx].content.startsWith('- '))) {
            const more = parseMap(childIndent)
            Object.assign(obj, more)
          }
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(rest))
      }
    }
    return arr
  }

  if (significant.length === 0) return {}
  return parseBlock(significant[0].indent) || {}
}

function mergeConfig(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base
  const out = {}
  for (const [key, val] of Object.entries(base || {})) {
    out[key] = val && typeof val === 'object' && !Array.isArray(val) ? mergeConfig(val, {}) : val
  }
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue
    if (val && typeof val === 'object' && !Array.isArray(val)
      && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = mergeConfig(base[key], val)
    } else {
      out[key] = val
    }
  }
  return out
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const s = String(raw).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'off'].includes(s)) return false
  return fallback
}

function configBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(s)) return true
    if (['0', 'false', 'no', 'off', ''].includes(s)) return false
  }
  if (typeof value === 'number') return value !== 0
  return fallback
}

function parseNumber(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

function parseCsvList(raw) {
  if (raw === undefined || raw === null) return undefined
  const parts = Array.isArray(raw) ? raw : String(raw).split(',')
  return parts.map(v => String(v).trim()).filter(Boolean)
}

/**
 * Load a JSON or YAML config file. When `configPath` is explicitly provided and missing,
 * fail fast instead of silently running with defaults.
 */
export function loadConfigFile(configPath, { explicit = true } = {}) {
  if (!configPath) return {}
  const resolved = path.resolve(String(configPath))
  if (!fs.existsSync(resolved)) {
    if (explicit) {
      const err = new Error(`Config file not found: ${resolved}`)
      err.code = 'CONFIG_NOT_FOUND'
      throw err
    }
    return {}
  }
  const text = fs.readFileSync(resolved, 'utf8')
  try {
    return resolved.toLowerCase().endsWith('.json') ? JSON.parse(text) : parseConfigYaml(text)
  } catch (err) {
    const wrapped = new Error(`Failed to parse config file ${resolved}: ${err?.message || 'parse error'}`)
    wrapped.code = 'CONFIG_PARSE_ERROR'
    throw wrapped
  }
}

/**
 * Load merged runtime configuration from file + environment overrides.
 * @param {{ env?: Record<string, string|undefined>, configPath?: string, defaultPath?: string }} [opts]
 */
export function loadRuntimeConfig({ env = process.env, configPath = undefined, defaultPath = DEFAULT_CONFIG_PATH } = {}) {
  const explicitPath = configPath ?? (env.DSH_DOTS_CONFIG && String(env.DSH_DOTS_CONFIG).trim() !== '' ? env.DSH_DOTS_CONFIG : null)
  let fileConfig = {}
  if (explicitPath) {
    fileConfig = loadConfigFile(explicitPath, { explicit: true })
  } else if (defaultPath && fs.existsSync(defaultPath)) {
    fileConfig = loadConfigFile(defaultPath, { explicit: false })
  }
  const config = mergeConfig(DEFAULT_CONFIG, fileConfig)

  // server env overrides
  if (env.DSH_DOTS_NODE_ID && String(env.DSH_DOTS_NODE_ID).trim()) {
    config.server.nodeId = String(env.DSH_DOTS_NODE_ID).trim()
  }
  if (env.DSH_DOTS_TIMEZONE && String(env.DSH_DOTS_TIMEZONE).trim()) {
    config.server.timezone = String(env.DSH_DOTS_TIMEZONE).trim()
  }

  // telegram env overrides
  if (env.DSH_DOTS_TELEGRAM_MODE && String(env.DSH_DOTS_TELEGRAM_MODE).trim()) {
    config.telegram.mode = String(env.DSH_DOTS_TELEGRAM_MODE).trim()
  }
  if (env.DSH_DOTS_TELEGRAM_MCP_URL !== undefined) {
    config.telegram.mcpUrl = String(env.DSH_DOTS_TELEGRAM_MCP_URL).trim()
  }
  if (env.DSH_DOTS_TELEGRAM_CHAT_ID && String(env.DSH_DOTS_TELEGRAM_CHAT_ID).trim()) {
    config.telegram.targetChatId = String(env.DSH_DOTS_TELEGRAM_CHAT_ID).trim()
  }
  if (env.DSH_DOTS_TELEGRAM_POLL_MS !== undefined) {
    config.telegram.pollIntervalMs = Math.max(0, parseNumber(env.DSH_DOTS_TELEGRAM_POLL_MS, config.telegram.pollIntervalMs))
  }
  if (env.DSH_DOTS_TELEGRAM_ALLOWED_SENDERS !== undefined) {
    config.telegram.allowedSenderIds = parseCsvList(env.DSH_DOTS_TELEGRAM_ALLOWED_SENDERS) || []
  }
  if (!Array.isArray(config.telegram.allowedSenderIds)) {
    config.telegram.allowedSenderIds = parseCsvList(config.telegram.allowedSenderIds) || []
  }
  if (!config.telegram.mcpUrl) config.telegram.mcpUrl = null

  // steel env overrides
  const baseSteelEnabled = configBoolean(config.steel.enabled, false)
  if (env.DSH_DOTS_STEEL_ENABLED !== undefined) {
    config.steel.enabled = parseBool(env.DSH_DOTS_STEEL_ENABLED, baseSteelEnabled)
  } else {
    config.steel.enabled = baseSteelEnabled
  }
  if (env.DSH_DOTS_STEEL_URL && String(env.DSH_DOTS_STEEL_URL).trim()) {
    config.steel.baseUrl = String(env.DSH_DOTS_STEEL_URL).trim()
  }
  if (env.DSH_DOTS_STEEL_MAX_SESSIONS !== undefined) {
    config.steel.maxSessions = parseNumber(env.DSH_DOTS_STEEL_MAX_SESSIONS, config.steel.maxSessions)
  }
  if (env.DSH_DOTS_STEEL_SESSION_TIMEOUT_MS !== undefined) {
    config.steel.sessionTimeoutMs = parseNumber(env.DSH_DOTS_STEEL_SESSION_TIMEOUT_MS, config.steel.sessionTimeoutMs)
  }
  if (env.DSH_DOTS_STEEL_REQUEST_TIMEOUT_MS !== undefined) {
    config.steel.requestTimeoutMs = parseNumber(env.DSH_DOTS_STEEL_REQUEST_TIMEOUT_MS, config.steel.requestTimeoutMs)
  }

  // llm env overrides
  if (env.DSH_DOTS_LLM_ROUTING_POLICY && String(env.DSH_DOTS_LLM_ROUTING_POLICY).trim()) {
    config.llm.routingPolicy = String(env.DSH_DOTS_LLM_ROUTING_POLICY).trim()
  }
  const baseAllowCash = configBoolean(config.llm.allowCashFallback, false)
  if (env.DSH_DOTS_ALLOW_CASH_FALLBACK !== undefined) {
    config.llm.allowCashFallback = parseBool(env.DSH_DOTS_ALLOW_CASH_FALLBACK, baseAllowCash)
  } else {
    config.llm.allowCashFallback = baseAllowCash
  }
  if (env.DSH_DOTS_DAILY_CASH_BUDGET_USD !== undefined) {
    config.llm.dailyCashBudgetUsd = parseNumber(env.DSH_DOTS_DAILY_CASH_BUDGET_USD, config.llm.dailyCashBudgetUsd)
  }
  config.dreamer.enabled = configBoolean(config.dreamer.enabled, true)
  config.atc.deepFocusBlockNonP0 = configBoolean(config.atc.deepFocusBlockNonP0, true)

  return config
}

/**
 * Parse a `host:port` or `[ipv6]:port` bind string.
 */
export function parseBind(bindStr, fallbackPort = 3840) {
  const raw = String(bindStr || '').trim()
  if (!raw) return { host: '127.0.0.1', port: fallbackPort }
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end > 0) {
      const host = raw.slice(1, end)
      const rest = raw.slice(end + 1)
      const port = rest.startsWith(':') ? Number(rest.slice(1)) || fallbackPort : fallbackPort
      return { host, port }
    }
  }
  const idx = raw.lastIndexOf(':')
  if (idx <= 0) return { host: raw, port: fallbackPort }
  const hostPart = raw.slice(0, idx)
  const portPart = raw.slice(idx + 1)
  // Multiple colons without brackets means a bare IPv6 literal (no port component).
  if (raw.indexOf(':') !== raw.lastIndexOf(':')) {
    return { host: raw, port: fallbackPort }
  }
  if (Number.isFinite(Number(portPart)) && portPart.trim() !== '') {
    return { host: hostPart, port: Number(portPart) }
  }
  return { host: hostPart.replace(/^\[|\]$/g, ''), port: Number(portPart) || fallbackPort }
}

/**
 * Resolve the HTTP listen target from config + DSH_DOTS_BIND.
 */
export function resolveListenTarget(config, env = process.env) {
  const port = Number(config?.server?.port ?? 3840)
  if (env.DSH_DOTS_BIND && String(env.DSH_DOTS_BIND).trim()) {
    const parsed = parseBind(env.DSH_DOTS_BIND, Number.isInteger(port) ? port : 3840)
    if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) {
      throw new Error(`Invalid DSH_DOTS_BIND port: ${parsed.port}`)
    }
    return parsed
  }
  const host = String(config?.server?.host || '127.0.0.1')
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid server.port: ${config?.server?.port}`)
  }
  return { host, port }
}

/**
 * Remote/wildcard binds require explicit opt-in (`DSH_DOTS_ALLOW_REMOTE_BIND=true`).
 * Defaults are loopback; container deployments explicitly set the env var because the
 * container-internal bind is isolated from the host publish address.
 */
export function assertBindAllowed(host, env = process.env) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '::1') return true
  if (net.isIPv4(h) && h.split('.')[0] === '127') return true
  if (String(env.DSH_DOTS_ALLOW_REMOTE_BIND || '').trim().toLowerCase() === 'true') return true
  const err = new Error(`Refusing non-loopback bind '${h}' without DSH_DOTS_ALLOW_REMOTE_BIND=true`)
  err.code = 'REMOTE_BIND_REQUIRES_OPT_IN'
  throw err
}

export { DEFAULT_CONFIG_PATH }
