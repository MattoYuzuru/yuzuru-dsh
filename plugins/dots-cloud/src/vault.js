/**
 * RAM-only VaultBroker, Tier C1/C2/C3 DLP Guard, and RedactionEngine.
 *
 * Loading precedence (first present wins unless merged explicitly):
 *  1. Passed secret file descriptor (`DSH_DOTS_VAULT_FD`, e.g., FD 3 opened by drop-priv entrypoint)
 *  2. systemd `CREDENTIALS_DIRECTORY` (`$CREDENTIALS_DIRECTORY/dsh_dots_vault` or `/vault`)
 *  3. Explicit vault file (`DSH_DOTS_VAULT_FILE`) — plaintext JSON (in ramfs) OR encrypted `vault.enc`
 *  4. Environment fallback (only allowlisted Tier C1/C2 variables when `allowEnvFallback` is true)
 *
 * Security invariants:
 *  - Tier C3 (`mac_only` — Keychain, SSH private keys, banking PANs, browser cookies, CLI subscriptions)
 *    are HARD-REJECTED and NEVER stored in the cloud VaultBroker.
 *  - Every loaded secret is registered in `RedactionEngine` so logs, errors, and LLM payloads never leak it.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const TIER_C1_ALLOWED_KEYS = new Set([
  'deepseek_api_key',
  'zai_api_key',
  'zai_coding_cn_api_key',
  'qwen_api_key',
  'dashscope_api_key',
  'gemini_api_key',
  'google_api_key',
  'openai_api_key',
  'anthropic_api_key',
  'openrouter_api_key',
  'github_readonly_pat',
  'dsh_dots_auth_token',
  'dsh_dots_hmac_secret',
  'dsh_dots_bridge_pubkey',
  'telegram_mcp_auth_token',
  'telegram_bot_token',
])

export const TIER_C2_ALLOWED_KEYS = new Set([
  'google_calendar_readonly_oauth',
  'gmail_readonly_oauth',
  'linear_scoped_oauth',
  'todoist_scoped_oauth',
])

export const TIER_C3_DENY_PATTERNS = [
  /keychain/i,
  /ssh[_-]?private/i,
  /id_ed25519/i,
  /id_rsa/i,
  /bank/i,
  /card[_-]?pan/i,
  /\bcvv\b/i,
  /cookie/i,
  /agent[_-]?chrome/i,
  /codex[_-]?oauth/i,
  /\bcodex\b/i,
  /claude[_-]?code/i,
  /antigravity/i,
  /chatgpt[_-]?plus/i,
  /chatgpt/i,
  /browser[_-]?session/i,
  /ozon/i,
  /lms[_-]?session/i,
  /confidential[_-]?nda/i,
  /secret[_-]?no[_-]?memory/i,
  /mac[_-]?only/i,
]

const ENV_TO_VAULT_MAP = Object.freeze({
  DEEPSEEK_API_KEY: 'deepseek_api_key',
  ZAI_API_KEY: 'zai_api_key',
  ZAI_CODING_CN_API_KEY: 'zai_coding_cn_api_key',
  QWEN_API_KEY: 'qwen_api_key',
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

const MAX_VAULT_BYTES = 8 * 1024 * 1024

function readVaultJsonSafely(rawJson) {
  try {
    return JSON.parse(rawJson)
  } catch {
    // Do not surface parser messages: they can include fragments of secret values.
    const err = new Error('Failed to parse vault JSON payload')
    err.code = 'VAULT_PARSE_ERROR'
    throw err
  }
}

/** Luhn checksum check for detecting accidental bank card PANs (13-19 digits). */
export function isLuhnValidPan(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false
  let sum = 0
  let alt = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48
    if (alt) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}

export function containsBankCardPan(text) {
  if (typeof text !== 'string' || text.length < 13) return false
  // Require non-alphanumeric boundaries so a digit run inside a random hex/API token
  // is not mistaken for a standalone bank card PAN.
  const candidates = text.match(/(?<![A-Za-z0-9_])(?:\d[ -]?){13,19}(?![A-Za-z0-9_])/g)
  if (!candidates) return false
  for (const raw of candidates) {
    const digits = raw.replace(/\D/g, '')
    if (digits.length >= 13 && digits.length <= 19 && isLuhnValidPan(digits)) {
      return true
    }
  }
  return false
}

export function containsPrivateKeyMaterial(text) {
  if (typeof text !== 'string') return false
  return /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/.test(text)
}

/**
 * Classify a credential key & value against the 3-tier Cloud Secret Boundary.
 * Returns `{ allowed: boolean, tier: 'C1' | 'C2' | 'C3', reason?: string }`.
 */
export function classifySecret(rawKey, rawValue, { extraAllowedKeys = [] } = {}) {
  const key = String(rawKey || '').trim().toLowerCase()
  if (!key) return { allowed: false, tier: 'C3', reason: 'empty_key' }

  for (const pat of TIER_C3_DENY_PATTERNS) {
    if (pat.test(key)) {
      return { allowed: false, tier: 'C3', reason: `tier_c3_key_pattern:${pat.source}` }
    }
  }

  const valStr = typeof rawValue === 'string'
    ? rawValue
    : (rawValue && typeof rawValue === 'object' ? JSON.stringify(rawValue) : String(rawValue ?? ''))

  if (containsPrivateKeyMaterial(valStr)) {
    return { allowed: false, tier: 'C3', reason: 'tier_c3_private_key_material' }
  }
  if (containsBankCardPan(valStr)) {
    return { allowed: false, tier: 'C3', reason: 'tier_c3_bank_card_pan' }
  }

  if (TIER_C1_ALLOWED_KEYS.has(key)) {
    return { allowed: true, tier: 'C1' }
  }
  if (TIER_C2_ALLOWED_KEYS.has(key)) {
    return { allowed: true, tier: 'C2' }
  }
  if (extraAllowedKeys.map(k => String(k).toLowerCase()).includes(key)) {
    return { allowed: true, tier: 'C2' }
  }

  return { allowed: false, tier: 'C3', reason: 'not_in_tier_c1_c2_allowlist' }
}

/**
 * Encrypt a vault payload object using AES-256-GCM.
 * Accepts either a 32-byte Buffer/hex key or an arbitrary passphrase (derived with scrypt).
 */
export function encryptVaultEnvelope(payloadObj, keyOrPassphrase) {
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const iv = crypto.randomBytes(12)
  let keyBuf
  let kdf = 'raw'
  let saltB64 = null

  if (Buffer.isBuffer(keyOrPassphrase) && keyOrPassphrase.length === 32) {
    keyBuf = keyOrPassphrase
  } else if (typeof keyOrPassphrase === 'string' && /^[0-9a-f]{64}$/i.test(keyOrPassphrase)) {
    keyBuf = Buffer.from(keyOrPassphrase, 'hex')
  } else {
    const salt = crypto.randomBytes(16)
    saltB64 = salt.toString('base64')
    kdf = 'scrypt-v1'
    keyBuf = crypto.scryptSync(String(keyOrPassphrase), salt, 32, { N: 16384, r: 8, p: 1 })
  }

  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  plaintext.fill(0)
  if (kdf !== 'raw') keyBuf.fill(0)

  return {
    v: 1,
    alg: 'aes-256-gcm',
    kdf,
    ...(saltB64 ? { salt: saltB64 } : {}),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

export function decryptVaultEnvelope(envelope, keyOrPassphrase) {
  if (!envelope || envelope.alg !== 'aes-256-gcm' || !envelope.iv || !envelope.tag || !envelope.ciphertext) {
    throw new Error('Invalid encrypted vault envelope')
  }
  let keyBuf
  if (envelope.kdf === 'scrypt-v1') {
    const salt = Buffer.from(envelope.salt, 'base64')
    keyBuf = crypto.scryptSync(String(keyOrPassphrase), salt, 32, { N: 16384, r: 8, p: 1 })
  } else if (Buffer.isBuffer(keyOrPassphrase) && keyOrPassphrase.length === 32) {
    keyBuf = keyOrPassphrase
  } else if (typeof keyOrPassphrase === 'string' && /^[0-9a-f]{64}$/i.test(keyOrPassphrase)) {
    keyBuf = Buffer.from(keyOrPassphrase, 'hex')
  } else {
    throw new Error('Raw AES-256-GCM envelope requires a 32-byte key')
  }

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyBuf,
    Buffer.from(envelope.iv, 'base64'),
  )
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
  const plainBuf = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ])
  let parsed
  try {
    parsed = JSON.parse(plainBuf.toString('utf8'))
  } catch {
    plainBuf.fill(0)
    if (envelope.kdf === 'scrypt-v1') keyBuf.fill(0)
    throw new Error('Decrypted vault payload is not valid JSON')
  }
  plainBuf.fill(0)
  if (envelope.kdf === 'scrypt-v1') keyBuf.fill(0)
  return parsed
}

/**
 * RedactionEngine scrubs all registered secret values + common API/token patterns from strings,
 * Error objects, and nested JSON structures before they hit logs or telemetry.
 */
export class RedactionEngine {
  constructor() {
    /** @type {Set<string>} */
    this._secrets = new Set()
    this._patterns = [
      /\bsk-[A-Za-z0-9_-]{12,}\b/g,
      /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
      /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    ]
  }

  registerSecret(value) {
    const seen = new WeakSet()
    const stack = [value]
    while (stack.length > 0) {
      const val = stack.pop()
      if (val === null || val === undefined) continue
      if (typeof val === 'string') {
        if (val.length >= 6) this._secrets.add(val)
        continue
      }
      if (typeof val !== 'object') continue
      if (seen.has(val)) continue
      seen.add(val)
      if (Array.isArray(val)) {
        for (const item of val) stack.push(item)
        continue
      }
      for (const v of Object.values(val)) stack.push(v)
    }
  }

  clear() {
    this._secrets.clear()
  }

  redactString(input) {
    if (typeof input !== 'string' || input.length === 0) return input
    let out = input
    // Sort longest first so partial substrings do not leave fragments behind
    const values = [...this._secrets].sort((a, b) => b.length - a.length)
    for (const secret of values) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]')
      }
    }
    for (const pat of this._patterns) {
      out = out.replace(pat, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'))
    }
    return out
  }

  redactError(err) {
    if (!err) return err
    if (err instanceof Error) {
      const clean = new Error(this.redactString(err.message))
      clean.name = err.name
      if (err.code) clean.code = err.code
      if (err.stack) clean.stack = this.redactString(err.stack)
      return clean
    }
    return this.redactString(String(err))
  }

  redactObject(obj, depth = 0) {
    if (depth > 8 || obj === null || obj === undefined) return obj
    if (typeof obj === 'string') return this.redactString(obj)
    if (typeof obj !== 'object') return obj
    if (obj instanceof Error) {
      return { name: obj.name, message: this.redactString(obj.message) }
    }
    if (Array.isArray(obj)) {
      return obj.map(item => this.redactObject(item, depth + 1))
    }
    const out = {}
    for (const [k, v] of Object.entries(obj)) {
      if (/^(authorization|x-api-key|api[_-]?key|secret|password|token|refresh_token|access_token|refreshToken|accessToken|client[_-]?secret|private[_-]?key)$/i.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = this.redactObject(v, depth + 1)
      }
    }
    return out
  }
}

export class VaultBroker {
  /**
   * @param {{
   *   redactor?: RedactionEngine,
   *   strictPolicy?: boolean,
   *   extraAllowedKeys?: string[],
   * }} [opts]
   */
  constructor(opts = {}) {
    this.redactor = opts.redactor || new RedactionEngine()
    this.strictPolicy = opts.strictPolicy !== false
    this.extraAllowedKeys = opts.extraAllowedKeys || []
    /** @type {Map<string, { value: any, tier: string, source: string, expiresAtMs?: number | null, status: string }>} */
    this._entries = new Map()
    this.rejectedKeys = []
    this.vaultGen = 0
    this.loadedFrom = 'uninitialized'
  }

  /**
   * Load secrets into RAM from FD, systemd CREDENTIALS_DIRECTORY, encrypted vault.enc, or env fallback.
   */
  load(options = {}) {
    const env = options.env || process.env
    const allowEnvFallback = options.allowEnvFallback !== false
    const vaultKey = options.vaultKey ?? env.DSH_DOTS_VAULT_KEY ?? null
    const vaultKeyFile = options.vaultKeyFile ?? env.DSH_DOTS_VAULT_KEY_FILE ?? null

    let rawJson = null
    let source = null

    // 1. Direct file descriptor (from drop-priv entrypoint FD 3)
    const fdVal = options.vaultFd ?? env.DSH_DOTS_VAULT_FD
    if (fdVal !== undefined && fdVal !== null && String(fdVal).trim() !== '') {
      const fd = Number(fdVal)
      if (Number.isInteger(fd) && fd >= 3) {
        const chunks = []
        let totalBytes = 0
        const buf = Buffer.alloc(4096)
        try {
          while (true) {
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, null)
            if (bytesRead <= 0) break
            totalBytes += bytesRead
            if (totalBytes > MAX_VAULT_BYTES) {
              const err = new Error('Vault payload exceeds maximum allowed size')
              err.code = 'VAULT_TOO_LARGE'
              throw err
            }
            chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
          }
        } finally {
          buf.fill(0)
          try { fs.closeSync(fd) } catch {}
        }
        rawJson = Buffer.concat(chunks).toString('utf8')
        source = `fd:${fd}`
      }
    }

    // 2. systemd CREDENTIALS_DIRECTORY
    if (!rawJson && (options.credentialsDir || env.CREDENTIALS_DIRECTORY)) {
      const credDir = options.credentialsDir || env.CREDENTIALS_DIRECTORY
      for (const candidate of ['dsh_dots_vault', 'vault', 'vault.json', 'vault.enc']) {
        const full = path.join(credDir, candidate)
        if (fs.existsSync(full)) {
          const st = fs.statSync(full)
          if (!st.isFile() || st.size > MAX_VAULT_BYTES) {
            throw new Error(`Refusing to load invalid or oversized vault credential: ${candidate}`)
          }
          rawJson = fs.readFileSync(full, 'utf8')
          source = `systemd:${candidate}`
          break
        }
      }
    }

    // 3. Explicit vault file (ramfs plaintext JSON or encrypted vault.enc)
    const vaultFile = options.vaultFile || env.DSH_DOTS_VAULT_FILE
    if (!rawJson && vaultFile && fs.existsSync(vaultFile)) {
      const st = fs.statSync(vaultFile)
      if (!st.isFile() || st.size > MAX_VAULT_BYTES) {
        throw new Error('Refusing to load invalid or oversized vault file')
      }
      rawJson = fs.readFileSync(vaultFile, 'utf8')
      source = `file:${path.basename(vaultFile)}`
    }

    // 4. Inline secrets map (for tests / RAM unlock)
    if (!rawJson && options.secrets && typeof options.secrets === 'object') {
      this._ingestMap(options.secrets, 'inline', options.vaultGen)
      this.loadedFrom = 'inline'
    } else if (rawJson) {
      let parsed = readVaultJsonSafely(rawJson)
      if (parsed && parsed.alg === 'aes-256-gcm' && parsed.ciphertext) {
        const effectiveKey = vaultKey || (vaultKeyFile && fs.existsSync(vaultKeyFile) ? fs.readFileSync(vaultKeyFile, 'utf8').trim() : null)
        if (!effectiveKey) {
          throw new Error('Encrypted vault.enc found but no decryption key provided')
        }
        parsed = decryptVaultEnvelope(parsed, effectiveKey)
        source = `${source}(decrypted)`
      }
      const secretsObj = parsed?.secrets && typeof parsed.secrets === 'object' ? parsed.secrets : parsed
      this._ingestMap(secretsObj, source, parsed?.vault_gen ?? parsed?.vaultGen)
      this.loadedFrom = source
    }

    // 5. Env fallback for missing Tier C1 keys (never overwrites sealed vault values)
    if (allowEnvFallback) {
      const envSecrets = {}
      for (const [envName, vaultName] of Object.entries(ENV_TO_VAULT_MAP)) {
        const val = env[envName]
        if (typeof val === 'string' && val.trim() !== '' && !this._entries.has(vaultName)) {
          envSecrets[vaultName] = val.trim()
        }
      }
      if (Object.keys(envSecrets).length > 0) {
        this._ingestMap(envSecrets, 'env')
        if (this.loadedFrom === 'uninitialized') this.loadedFrom = 'env'
      }
    }

    return this.summary()
  }

  _ingestMap(obj, source, vaultGen) {
    if (!obj || typeof obj !== 'object') return
    if (Number.isInteger(vaultGen) && vaultGen > this.vaultGen) {
      this.vaultGen = vaultGen
    }
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      if (rawKey === 'vault_gen' || rawKey === 'vaultGen' || rawKey === 'exported_at') continue
      if (rawVal === null || rawVal === undefined || rawVal === '') continue
      const key = String(rawKey).trim().toLowerCase()
      const verdict = classifySecret(key, rawVal, { extraAllowedKeys: this.extraAllowedKeys })
      if (!verdict.allowed) {
        this.rejectedKeys.push({ key, tier: verdict.tier, reason: verdict.reason, source })
        if (this.strictPolicy && source !== 'env') {
          // Hard quarantine: never store Tier C3 in RAM vault; log key name only (never value!)
          continue
        }
        continue
      }
      this._entries.set(key, {
        value: rawVal,
        tier: verdict.tier,
        source,
        status: 'ACTIVE',
        expiresAtMs: typeof rawVal === 'object' && rawVal?.expires_at_ms ? Number(rawVal.expires_at_ms) : null,
      })
      this.redactor.registerSecret(rawVal)
    }
  }

  setSecret(rawKey, rawVal, { source = 'runtime' } = {}) {
    const key = String(rawKey || '').trim().toLowerCase()
    const verdict = classifySecret(key, rawVal, { extraAllowedKeys: this.extraAllowedKeys })
    if (!verdict.allowed) {
      this.rejectedKeys.push({ key, tier: verdict.tier, reason: verdict.reason, source })
      throw new Error(`Refused to store ${verdict.tier} secret '${key}' in cloud vault (${verdict.reason})`)
    }
    this._entries.set(key, {
      value: rawVal,
      tier: verdict.tier,
      source,
      status: 'ACTIVE',
      expiresAtMs: typeof rawVal === 'object' && rawVal?.expires_at_ms ? Number(rawVal.expires_at_ms) : null,
    })
    this.redactor.registerSecret(rawVal)
    this.vaultGen += 1
  }

  markExpired(rawKey, reason = 'EXPIRED_NEEDS_REAUTH') {
    const key = String(rawKey || '').trim().toLowerCase()
    const entry = this._entries.get(key)
    if (entry) {
      entry.status = reason
    }
  }

  get(rawKey) {
    const key = String(rawKey || '').trim().toLowerCase().replace(/^vault:\/\//, '')
    const entry = this._entries.get(key)
    if (!entry || entry.status !== 'ACTIVE') return null
    return entry.value
  }

  has(rawKey) {
    return this.get(rawKey) !== null
  }

  /**
   * Resolve a `vault://<key>` handle to its secret value outside LLM context.
   */
  resolveHandle(handle) {
    if (typeof handle !== 'string') return null
    if (handle.startsWith('vault://')) {
      return this.get(handle.slice('vault://'.length))
    }
    return this.get(handle)
  }

  /** Non-secret metadata inventory safe to return in authenticated /api/status. */
  summary() {
    const keys = []
    for (const [key, entry] of this._entries.entries()) {
      keys.push({
        key,
        tier: entry.tier,
        source: entry.source,
        status: entry.status,
        expiresAtMs: entry.expiresAtMs ?? null,
      })
    }
    return {
      loadedFrom: this.loadedFrom,
      vaultGen: this.vaultGen,
      activeCount: keys.filter(k => k.status === 'ACTIVE').length,
      rejectedCount: this.rejectedKeys.length,
      keys,
    }
  }

  /** Clear all secret references from memory on graceful shutdown. */
  zeroize() {
    this._entries.clear()
    this.redactor.clear()
  }
}
