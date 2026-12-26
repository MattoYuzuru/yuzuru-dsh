#!/usr/bin/env node
/**
 * Sealed Secrets Push CLI (`scripts/sync-vault-to-cloud.mjs`)
 *
 * Security invariants:
 *  1. Reads ONLY allowlisted Tier C1/C2 keys from `~/.dsh/.credentials.yaml` (and optional env vars).
 *  2. Strictly REFUSES Tier C3 Mac-only keys (Keychain, SSH private keys, banking PANs,
 *     agent-chrome cookies, CLI subscriptions: codex/claude-code/antigravity/chatgpt).
 *  3. Persists shared local bridge auth (`dsh_dots_auth_token` + `dsh_dots_hmac_secret`)
 *     ONLY to `~/.dsh/dots-bridge-auth.json` (or `--auth-file`) with atomic `0o600` write,
 *     NEVER printing secret values to stdout/stderr!
 *  4. Streams payload strictly in memory over SSH stdin -> `sudo /usr/local/sbin/dsh-dots-seal-vault`
 *     (which invokes `systemd-creds encrypt` atomically). ZERO plaintext files on local or remote disk,
 *     ZERO secrets passed in CLI argv!
 *
 * Usage:
 *   node scripts/sync-vault-to-cloud.mjs --dry-run
 *   node scripts/sync-vault-to-cloud.mjs --dry-run --generate-auth [--auth-file ~/.dsh/dots-bridge-auth.json]
 *   node scripts/sync-vault-to-cloud.mjs --host <ssh-host> [--generate-auth] [--auth-file ~/.dsh/dots-bridge-auth.json] [--age-pubkey age1...] [--input ~/.dsh/.credentials.yaml]
 *   (`--host` may also be supplied via DSH_DOTS_SSH_HOST; it is required for a real push.)
 */

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_BRIDGE_AUTH_FILE, ensureBridgeAuth } from '../src/auth.js'
import { classifySecret, encryptVaultEnvelope, RedactionEngine, TIER_C2_ALLOWED_KEYS } from '../src/vault.js'

const PROVIDER_TO_VAULT_KEY = Object.freeze({
  deepseek: 'deepseek_api_key',
  'deepseek-official': 'deepseek_api_key',
  'llm-deepseek': 'deepseek_api_key',
  deepseek_api_key: 'deepseek_api_key',
  zai: 'zai_api_key',
  'zai-54': 'zai_api_key',
  'zai-coding': 'zai_api_key',
  'zai-coding-plan': 'zai_api_key',
  zai_api_key: 'zai_api_key',
  'zai-cn': 'zai_coding_cn_api_key',
  'zai-coding-cn': 'zai_coding_cn_api_key',
  zai_coding_cn_api_key: 'zai_coding_cn_api_key',
  qwen: 'qwen_api_key',
  'qwen-token-plan-individual': 'qwen_api_key',
  qwen_token_plan_individual_api_key: 'qwen_api_key',
  qwen_token_plan_api_key: 'qwen_api_key',
  qwen_api_key: 'qwen_api_key',
  dashscope: 'dashscope_api_key',
  dashscope_api_key: 'dashscope_api_key',
  gemini: 'gemini_api_key',
  'gemini-official': 'gemini_api_key',
  'google-gemini': 'gemini_api_key',
  gemini_api_key: 'gemini_api_key',
  google: 'google_api_key',
  google_api_key: 'google_api_key',
  openai: 'openai_api_key',
  'openai-official': 'openai_api_key',
  openai_api_key: 'openai_api_key',
  anthropic: 'anthropic_api_key',
  anthropic_api_key: 'anthropic_api_key',
  openrouter: 'openrouter_api_key',
  openrouter_api_key: 'openrouter_api_key',
  github: 'github_readonly_pat',
  github_readonly_pat: 'github_readonly_pat',
})

const ENV_ALLOWLIST_MAP = Object.freeze({
  DEEPSEEK_API_KEY: 'deepseek_api_key',
  ZAI_API_KEY: 'zai_api_key',
  ZAI_CODING_CN_API_KEY: 'zai_coding_cn_api_key',
  QWEN_API_KEY: 'qwen_api_key',
  QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY: 'qwen_api_key',
  DASHSCOPE_API_KEY: 'dashscope_api_key',
  GEMINI_API_KEY: 'gemini_api_key',
  GOOGLE_API_KEY: 'google_api_key',
  OPENAI_API_KEY: 'openai_api_key',
  ANTHROPIC_API_KEY: 'anthropic_api_key',
  OPENROUTER_API_KEY: 'openrouter_api_key',
  GITHUB_READONLY_PAT: 'github_readonly_pat',
  DSH_DOTS_AUTH_TOKEN: 'dsh_dots_auth_token',
  DSH_DOTS_HMAC_SECRET: 'dsh_dots_hmac_secret',
  DSH_DOTS_BRIDGE_PUBKEY: 'dsh_dots_bridge_pubkey',
  TELEGRAM_MCP_AUTH_TOKEN: 'telegram_mcp_auth_token',
})

function unquoteYaml(val) {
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

function stripInlineComment(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith('"') || s.startsWith("'")) {
    const quote = s[0]
    for (let i = 1; i < s.length; i++) {
      if (quote === '"' && s[i] === '\\') {
        i += 1
        continue
      }
      if (quote === "'" && s[i] === "'" && s[i + 1] === "'") {
        i += 1
        continue
      }
      if (s[i] === quote) {
        return s.slice(0, i + 1)
      }
    }
    return s
  }
  return s.replace(/\s+#.*$/, '').trim()
}

function isCompleteQuotedString(s) {
  const trimmed = s.trim()
  if (trimmed.length < 2) return false
  if (trimmed.startsWith('"')) {
    let escaped = false
    for (let i = 1; i < trimmed.length; i++) {
      if (escaped) {
        escaped = false
        continue
      }
      if (trimmed[i] === '\\') {
        escaped = true
        continue
      }
      if (trimmed[i] === '"') {
        return i === trimmed.length - 1 || /^\s*(?:#.*)?$/.test(trimmed.slice(i + 1))
      }
    }
    return false
  }
  if (trimmed.startsWith("'")) {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i += 1
          continue
        }
        return i === trimmed.length - 1 || /^\s*(?:#.*)?$/.test(trimmed.slice(i + 1))
      }
    }
    return false
  }
  return true
}

/** Find YAML mapping separator `:` outside quotes (at EOL or followed by whitespace). */
function findYamlKeyColon(line) {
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
        return line[j] === ':' && (j + 1 === line.length || line[j + 1] === ' ' || line[j + 1] === '\t') ? j : -1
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

function parseScalarLiteral(raw) {
  const cleaned = stripInlineComment(raw)
  if (cleaned === '[]') return []
  if (cleaned === '{}') return {}
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map(part => unquoteYaml(part))
  }
  return unquoteYaml(cleaned)
}

function findNextSignificantLine(lines, startIdx) {
  for (let j = startIdx; j < lines.length; j++) {
    const t = lines[j].trim()
    if (!t || t.startsWith('#')) continue
    return { index: j, indent: lines[j].search(/\S/), trimmed: t }
  }
  return null
}

/**
 * Zero-dependency YAML subset parser tailored for `~/.dsh/.credentials.yaml`.
 * Supports:
 *  - JSON objects/arrays
 *  - Nested mappings (`records:`, `refs:`, `payload:`)
 *  - YAML arrays/sequences (`- value`, `- key: value`, indentless or indented)
 *  - Block scalars (`|`, `|-`, `|+`, `>`, `>-`, `>+`)
 *  - Multi-line quoted & plain folded scalars (e.g. wrapped cookies or long tokens)
 */
export function parseCredentialsYaml(yamlText) {
  const trimmed = String(yamlText || '').trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      throw new Error('Credentials file is not valid JSON')
    }
  }

  const lines = trimmed.split(/\r?\n/)
  const root = {}
  /** @type {Array<{ type: 'map' | 'array', parentIndent?: number, itemIndent?: number, obj: any }>} */
  const stack = [{ type: 'map', parentIndent: -1, obj: root }]

  const consumeBlockScalar = (startIdx, parentIndent, header) => {
    const match = header.match(/^([|>])([+-])?(\d+)?(?:\s+#.*)?$/)
    const style = match[1]
    const chomp = match[2] || ''
    const collected = []
    let blockIndent = null
    let i = startIdx
    for (; i < lines.length; i++) {
      const raw = lines[i]
      if (!raw.trim()) {
        collected.push('')
        continue
      }
      const lineIndent = raw.search(/\S/)
      if (lineIndent <= parentIndent) break
      if (blockIndent === null) blockIndent = lineIndent
      collected.push(raw.slice(Math.min(blockIndent, lineIndent)))
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop()
    }
    let val
    if (style === '|') {
      val = collected.join('\n')
    } else {
      const parts = []
      for (let k = 0; k < collected.length; k++) {
        if (collected[k] === '') {
          parts.push('\n')
        } else if (k > 0 && collected[k - 1] !== '') {
          parts.push(` ${collected[k]}`)
        } else {
          parts.push(collected[k])
        }
      }
      val = parts.join('')
    }
    if (chomp === '-') val = val.replace(/\n+$/, '')
    return { value: val, nextIndex: i }
  }

  const consumeScalarWithContinuations = (startIdx, keyIndent, rawRest) => {
    // 1. Block scalar (`|`, `|-`, `>`, `>-`, etc.)
    if (/^([|>])([+-])?(\d+)?(?:\s+#.*)?$/.test(rawRest)) {
      return consumeBlockScalar(startIdx + 1, keyIndent, rawRest)
    }

    // 2. Multi-line quoted scalar (double or single quote spanning multiple lines)
    if ((rawRest.startsWith('"') || rawRest.startsWith("'")) && !isCompleteQuotedString(rawRest)) {
      let combined = rawRest
      let i = startIdx + 1
      for (; i < lines.length; i++) {
        const raw = lines[i]
        const trimmedLine = raw.trim()
        if (!trimmedLine) {
          combined += '\n'
          continue
        }
        const lineIndent = raw.search(/\S/)
        if (lineIndent <= keyIndent && !trimmedLine.endsWith(rawRest[0])) break
        combined += ` ${trimmedLine}`
        if (isCompleteQuotedString(combined)) {
          i += 1
          break
        }
      }
      return { value: parseScalarLiteral(combined), nextIndex: i }
    }

    // 3. Single-line quoted scalar OR flow container (`[]` / `{}` / `[...]`)
    const stripped = stripInlineComment(rawRest)
    if (stripped.startsWith('"') || stripped.startsWith("'") || stripped === '[]' || stripped === '{}' || (stripped.startsWith('[') && stripped.endsWith(']'))) {
      return { value: parseScalarLiteral(stripped), nextIndex: startIdx + 1 }
    }

    // 4. Plain scalar (may continue on subsequent lines indented strictly deeper than `keyIndent`)
    const parts = [stripped]
    let i = startIdx + 1
    for (; i < lines.length; i++) {
      const raw = lines[i]
      const t = raw.trim()
      if (!t) continue
      const lineIndent = raw.search(/\S/)
      if (lineIndent <= keyIndent) break
      if (t.startsWith('#')) continue
      parts.push(stripInlineComment(t))
    }
    return { value: unquoteYaml(parts.join(' ')), nextIndex: i }
  }

  const unwindStack = (indent, isSeqItem) => {
    while (stack.length > 1) {
      const top = stack[stack.length - 1]
      if (top.type === 'array') {
        if (isSeqItem && indent === top.itemIndent) break
        if (indent <= top.itemIndent) {
          stack.pop()
          continue
        }
        break
      }
      if (indent <= top.parentIndent) {
        stack.pop()
        continue
      }
      break
    }
  }

  let idx = 0
  while (idx < lines.length) {
    const rawLine = lines[idx]
    const trimmedLine = rawLine.trim()
    if (!trimmedLine || trimmedLine.startsWith('#')) {
      idx += 1
      continue
    }

    const indent = rawLine.search(/\S/)
    const isSeqItem = trimmedLine === '-' || trimmedLine.startsWith('- ') || trimmedLine.startsWith('-\t')
    unwindStack(indent, isSeqItem)

    if (isSeqItem) {
      let top = stack[stack.length - 1]
      if (top.type !== 'array') {
        // Fallback if YAML root or unexpected list without parent array frame
        idx += 1
        continue
      }
      const afterDash = trimmedLine === '-' ? '' : trimmedLine.slice(2).trim()
      if (!afterDash) {
        const nextSig = findNextSignificantLine(lines, idx + 1)
        if (nextSig && nextSig.indent > indent && (nextSig.trimmed === '-' || nextSig.trimmed.startsWith('- '))) {
          const nestedArr = []
          top.obj.push(nestedArr)
          stack.push({ type: 'array', itemIndent: nextSig.indent, obj: nestedArr })
        } else {
          const itemObj = {}
          top.obj.push(itemObj)
          stack.push({ type: 'map', parentIndent: indent, obj: itemObj })
        }
        idx += 1
        continue
      }

      const colonIdx = findYamlKeyColon(afterDash)
      if (colonIdx > 0) {
        const itemObj = {}
        top.obj.push(itemObj)
        stack.push({ type: 'map', parentIndent: indent, obj: itemObj })
        const rawKey = unquoteYaml(afterDash.slice(0, colonIdx))
        const rawRest = afterDash.slice(colonIdx + 1).trim()
        const keyCol = indent + 2
        if (rawRest === '') {
          const nextSig = findNextSignificantLine(lines, idx + 1)
          if (nextSig && nextSig.indent >= keyCol && (nextSig.trimmed === '-' || nextSig.trimmed.startsWith('- '))) {
            const childArr = []
            itemObj[rawKey] = childArr
            stack.push({ type: 'array', itemIndent: nextSig.indent, obj: childArr })
          } else {
            const childObj = {}
            itemObj[rawKey] = childObj
            stack.push({ type: 'map', parentIndent: keyCol, obj: childObj })
          }
          idx += 1
        } else {
          const { value, nextIndex } = consumeScalarWithContinuations(idx, keyCol, rawRest)
          itemObj[rawKey] = value
          idx = nextIndex
        }
      } else {
        const { value, nextIndex } = consumeScalarWithContinuations(idx, indent, afterDash)
        top.obj.push(value)
        idx = nextIndex
      }
      continue
    }

    const colonIdx = findYamlKeyColon(trimmedLine)
    if (colonIdx <= 0) {
      idx += 1
      continue
    }

    const top = stack[stack.length - 1]
    if (top.type !== 'map') {
      idx += 1
      continue
    }

    const rawKey = unquoteYaml(trimmedLine.slice(0, colonIdx))
    const rawRest = trimmedLine.slice(colonIdx + 1).trim()

    if (rawRest === '') {
      const nextSig = findNextSignificantLine(lines, idx + 1)
      if (nextSig && nextSig.indent >= indent && (nextSig.trimmed === '-' || nextSig.trimmed.startsWith('- '))) {
        const childArr = []
        top.obj[rawKey] = childArr
        stack.push({ type: 'array', itemIndent: nextSig.indent, obj: childArr })
      } else {
        const childObj = {}
        top.obj[rawKey] = childObj
        stack.push({ type: 'map', parentIndent: indent, obj: childObj })
      }
      idx += 1
    } else {
      const { value, nextIndex } = consumeScalarWithContinuations(idx, indent, rawRest)
      top.obj[rawKey] = value
      idx = nextIndex
    }
  }

  return root
}

function resolveMappedProviderKey(rawIdentifier) {
  const lowerK = String(rawIdentifier || '').trim().toLowerCase()
  if (!lowerK) return ''
  if (PROVIDER_TO_VAULT_KEY[lowerK]) return PROVIDER_TO_VAULT_KEY[lowerK]
  if (lowerK.includes('/')) {
    const slashIdx = lowerK.indexOf('/')
    const scope = lowerK.slice(0, slashIdx)
    const slug = lowerK.slice(slashIdx + 1)
    const tail = lowerK.split('/').pop()
    if (PROVIDER_TO_VAULT_KEY[slug]) return PROVIDER_TO_VAULT_KEY[slug]
    if (PROVIDER_TO_VAULT_KEY[tail]) return PROVIDER_TO_VAULT_KEY[tail]
    if (PROVIDER_TO_VAULT_KEY[scope]) return PROVIDER_TO_VAULT_KEY[scope]
    return tail
  }
  return lowerK
}

function isOAuthGrantObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  if (String(v.kind || '').toLowerCase() === 'grant') return true
  if (v.refresh_token || v.access_token || v.refreshToken || v.accessToken) return true
  if (v.payload && typeof v.payload === 'object' && !Array.isArray(v.payload)) {
    const p = v.payload
    if (p.refresh || p.refresh_token || p.refreshToken || p.access || p.access_token || p.accessToken) {
      return true
    }
  }
  return false
}

function extractRecordApiKey(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const direct = v.apiKey || v.api_key || v.token || v.secret || v.key || v.value
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  if (v.payload && typeof v.payload === 'object' && !Array.isArray(v.payload)) {
    const nested = v.payload.apiKey || v.payload.api_key || v.payload.key || v.payload.token || v.payload.secret || v.payload.value
    if (typeof nested === 'string' && nested.trim() !== '') return nested.trim()
  }
  return null
}

/**
 * Flatten & filter parsed `~/.dsh/.credentials.yaml` against the strict Tier C1/C2 allowlist.
 * Returns `{ allowed: Record<string, any>, blocked: Array<{ key, tier, reason }> }`.
 */
export function extractAllowlistedSecrets(parsedYaml, {
  env = {},
  extraAllowedKeys = [],
  includeTelegramBot = false,
  generateAuthIfMissing = false,
  bridgeAuth = null,
} = {}) {
  const candidates = {}

  const addCandidate = (rawKey, rawVal) => {
    if (rawVal === undefined || rawVal === null || rawVal === '') return
    const k = String(rawKey).trim().toLowerCase()
    if (!k) return
    candidates[k] = rawVal
  }

  const processRecord = (recordKey, v) => {
    const lowerK = String(recordKey || '').trim().toLowerCase()
    const slug = lowerK.includes('/') ? lowerK.split('/').pop() : lowerK

    if (isOAuthGrantObject(v)) {
      // OAuth grants for CLI subscriptions (codex, claude-code, antigravity, chatgpt, browser-session)
      // MUST be recorded as candidates so DLP logs their hard Tier C3 block!
      const canonicalSlug = slug.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
      const canonicalGrantKey = canonicalSlug.endsWith('_oauth') ? canonicalSlug : `${canonicalSlug}_oauth`
      let grantKey
      if (TIER_C2_ALLOWED_KEYS.has(canonicalGrantKey)) {
        grantKey = canonicalGrantKey
      } else if (slug.endsWith('_oauth')) {
        grantKey = slug
      } else if (candidates[`${slug}_oauth`]) {
        grantKey = `${lowerK.replace(/[^a-z0-9_-]+/g, '_')}_oauth`
      } else {
        grantKey = `${slug}_oauth`
      }
      addCandidate(grantKey, v)
      return
    }

    const secretVal = extractRecordApiKey(v)
    if (secretVal) {
      const mappedKey = resolveMappedProviderKey(lowerK)
      addCandidate(mappedKey, secretVal)
      return
    }

    walk(v, lowerK)
  }

  const walk = (obj, prefix = '') => {
    if (!obj || typeof obj !== 'object') return

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const item = obj[i]
        if (!item || typeof item !== 'object') continue
        const recId = item.id || item.recordKey || item.record_key || item.provider || item.name || item.slug
        if (recId) {
          processRecord(String(recId), item)
        } else {
          walk(item, `${prefix}[${i}]`)
        }
      }
      return
    }

    for (const [k, v] of Object.entries(obj)) {
      const lowerK = k.toLowerCase()
      // Skip non-secret top-level schema metadata (e.g. `version: 1`)
      if (!prefix && (lowerK === 'version' || lowerK === 'schema_version' || lowerK === 'schemaversion')) {
        if (typeof v !== 'object') continue
      }

      const fullKey = prefix ? `${prefix}/${k}` : k
      if (v && typeof v === 'object') {
        if (Array.isArray(v)) {
          walk(v, fullKey)
        } else {
          processRecord(k, v)
        }
      } else if (typeof v === 'string' && v.trim() !== '') {
        const mappedKey = resolveMappedProviderKey(lowerK)
        addCandidate(mappedKey, v.trim())
      }
    }
  }

  walk(parsedYaml)

  // Allow explicit Tier C1 env overrides (never C3)
  for (const [envName, vaultKey] of Object.entries(ENV_ALLOWLIST_MAP)) {
    if (typeof env[envName] === 'string' && env[envName].trim() !== '' && !candidates[vaultKey]) {
      candidates[vaultKey] = env[envName].trim()
    }
  }

  // Merge pre-loaded shared bridge auth file tokens (if not already overridden by credentials/env)
  if (bridgeAuth && typeof bridgeAuth === 'object') {
    if (bridgeAuth.dsh_dots_auth_token && !candidates.dsh_dots_auth_token) {
      candidates.dsh_dots_auth_token = bridgeAuth.dsh_dots_auth_token
    }
    if (bridgeAuth.dsh_dots_hmac_secret && !candidates.dsh_dots_hmac_secret) {
      candidates.dsh_dots_hmac_secret = bridgeAuth.dsh_dots_hmac_secret
    }
    if (bridgeAuth.dsh_dots_bridge_pubkey && !candidates.dsh_dots_bridge_pubkey) {
      candidates.dsh_dots_bridge_pubkey = bridgeAuth.dsh_dots_bridge_pubkey
    }
  }

  if (generateAuthIfMissing) {
    if (!candidates.dsh_dots_auth_token) {
      candidates.dsh_dots_auth_token = crypto.randomBytes(32).toString('hex')
    }
    if (!candidates.dsh_dots_hmac_secret) {
      candidates.dsh_dots_hmac_secret = crypto.randomBytes(32).toString('hex')
    }
  }

  const allowed = {}
  const blocked = []

  for (const [key, value] of Object.entries(candidates)) {
    if (key === 'telegram_bot_token' && !includeTelegramBot) {
      blocked.push({ key, tier: 'C1', reason: 'needs_explicit_telegram_bot_opt_in' })
      continue
    }
    const verdict = classifySecret(key, value, { extraAllowedKeys })
    if (verdict.allowed) {
      allowed[key] = value
    } else {
      blocked.push({ key, tier: verdict.tier, reason: verdict.reason })
    }
  }

  return { allowed, blocked }
}

function runPipeCommand(cmd, args, stdinBuffer) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    proc.stdout.on('data', c => stdout.push(c))
    proc.stderr.on('data', c => stderr.push(c))
  proc.on('error', reject)
  proc.stdin.on('error', () => {})
    proc.on('close', (code) => {
      const outBuf = Buffer.concat(stdout)
      const errStr = Buffer.concat(stderr).toString('utf8').trim()
      if (code !== 0) {
        reject(new Error(`${cmd} exited with code ${code}: ${errStr}`))
      } else {
        resolve({ stdout: outBuf, stderr: errStr })
      }
    })
    proc.stdin.end(stdinBuffer)
  })
}

async function main() {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback = null) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const hasFlag = (flag) => args.includes(flag)

  const inputPath = getArg('--input', path.join(os.homedir(), '.dsh', '.credentials.yaml'))
  const explicitAuthFile = getArg('--auth-file', null)
  const authFile = explicitAuthFile || process.env.DSH_DOTS_AUTH_FILE || DEFAULT_BRIDGE_AUTH_FILE
  const sshHost = getArg('--host', process.env.DSH_DOTS_SSH_HOST || null)
  const agePubKey = getArg('--age-pubkey', process.env.DSH_DOTS_AGE_PUBKEY || null)
  const encryptPassphraseEnv = getArg('--envelope-key-env', null)
  const dryRun = hasFlag('--dry-run')
  const generateAuth = hasFlag('--generate-auth')
  const dedicated = hasFlag('--telegram-only')
  if (dedicated && (!getArg('--input') || generateAuth || explicitAuthFile)) {
    throw new Error('Telegram-only sync requires --input pointing to a dedicated private JSON file and no bridge options')
  }

  const redactor = new RedactionEngine()

  let parsed = {}
  if (dedicated) {
    const meta = fs.lstatSync(inputPath)
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > 16384 ||
      (process.getuid && (meta.uid !== process.getuid() || (meta.mode & 0o077)))) {
      throw new Error('Telegram-only input must be a private regular file (0600)')
    }
    try { parsed = JSON.parse(fs.readFileSync(inputPath, 'utf8')) }
    catch { throw new Error('Invalid Telegram-only JSON') }
    if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 2 ||
        typeof parsed.telegram_bot_token !== 'string' || !/^[1-9]\d{3,15}:[A-Za-z0-9_-]{30,128}$/.test(parsed.telegram_bot_token) ||
        typeof parsed.deepseek_api_key !== 'string' || !parsed.deepseek_api_key.trim()) {
      throw new Error('Provide exactly telegram_bot_token and deepseek_api_key')
    }
  } else if (fs.existsSync(inputPath)) {
    const stat = fs.statSync(inputPath)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) {
      throw new Error('Credentials input must be a regular file smaller than 8 MiB')
    }
    parsed = parseCredentialsYaml(fs.readFileSync(inputPath, 'utf8'))
  } else if (!dryRun) {
    console.warn(`[sync-vault] Warning: ${inputPath} not found; falling back to allowlisted env vars & auth file.`)
  }

  // Extract credentials & allowlisted env vars first (without generating auth yet)
  const initial = dedicated ? null : extractAllowlistedSecrets(parsed, {
    env: process.env,
    generateAuthIfMissing: false,
  })

  // Resolve/generate/persist local bridge auth file (`0o600` atomic write, NEVER logged!)
  const shouldGenerateOrPersist = generateAuth || !dryRun
  const authResolution = dedicated ? {} : ensureBridgeAuth({
    authFile,
    existing: {
      dsh_dots_auth_token: initial.allowed.dsh_dots_auth_token,
      dsh_dots_hmac_secret: initial.allowed.dsh_dots_hmac_secret,
      dsh_dots_bridge_pubkey: initial.allowed.dsh_dots_bridge_pubkey,
    },
    generateIfMissing: shouldGenerateOrPersist,
    persist: shouldGenerateOrPersist,
    ignorePermissionError: !explicitAuthFile && dryRun && !generateAuth,
  })

  const { allowed, blocked } = extractAllowlistedSecrets(parsed, {
    env: dedicated ? {} : process.env,
    bridgeAuth: authResolution,
    includeTelegramBot: dedicated || hasFlag('--include-telegram-bot'),
    generateAuthIfMissing: false,
  })

  if (dedicated && (Object.keys(allowed).sort().join(',') !== 'deepseek_api_key,telegram_bot_token' || blocked.length)) {
    throw new Error('Refusing incomplete Telegram-only vault')
  }

  for (const val of Object.values(allowed)) {
    redactor.registerSecret(val)
  }

  const payload = {
    vault_gen: Date.now(),
    exported_at: new Date().toISOString(),
    secrets: allowed,
  }

  // Report ONLY key names & classifications — NEVER print any secret value!
  console.log(JSON.stringify({
    event: 'dsh_vault_sync.audit',
    inputPath,
    authFile: dedicated ? undefined : authFile,
    authLoadedFromFile: authResolution.loadedFromFile,
    authGenerated: authResolution.generated,
    authPersisted: authResolution.persisted,
    dryRun,
    allowedKeys: Object.keys(allowed).sort(),
    blockedKeys: blocked,
  }, null, 2))

  if (dryRun) {
    return
  }

  if (!sshHost) {
    throw new Error('Missing SSH host: pass --host <host> or set DSH_DOTS_SSH_HOST')
  }
  if (String(sshHost).startsWith('-')) {
    throw new Error('Invalid SSH host: must not start with "-"')
  }

  if (Object.keys(allowed).length === 0) {
    console.error('[sync-vault] Refusing to push empty vault (0 allowlisted Tier C1/C2 keys found).')
    process.exit(1)
  }

  let wireBuf = Buffer.from(JSON.stringify(payload), 'utf8')
  const remoteCmd = agePubKey
    ? 'sudo /usr/local/sbin/dsh-dots-seal-vault --age'
    : 'sudo /usr/local/sbin/dsh-dots-seal-vault'

  if (encryptPassphraseEnv && process.env[encryptPassphraseEnv]) {
    const envObj = encryptVaultEnvelope(payload, process.env[encryptPassphraseEnv])
    wireBuf.fill(0)
    wireBuf = Buffer.from(JSON.stringify(envObj), 'utf8')
  }

  if (agePubKey) {
    const enc = await runPipeCommand('age', ['-r', agePubKey], wireBuf)
    wireBuf.fill(0)
    wireBuf = enc.stdout
  }

  try {
    const sshRes = await runPipeCommand('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      sshHost,
      remoteCmd,
    ], wireBuf)
    const safeOut = redactor.redactString(sshRes.stdout.toString('utf8').trim())
    console.log(safeOut || '[sync-vault] Sealed vault synced successfully.')
  } catch (err) {
    throw redactor.redactError(err)
  } finally {
    wireBuf.fill(0)
  }
}

const __filename = fileURLToPath(import.meta.url)
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename)
  }
}
if (isMainModule()) {
  main().catch((err) => {
    console.error('[sync-vault] FAILED:', err?.message || err)
    process.exit(1)
  })
}
