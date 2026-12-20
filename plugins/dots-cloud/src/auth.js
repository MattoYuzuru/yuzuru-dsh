/**
 * Authentication module for dsh-dots-cloud HTTP & WebSocket endpoints.
 *
 * Supports:
 *  1. Constant-time Bearer token authentication (`Authorization: Bearer <token>`)
 *  2. Constant-time HMAC-SHA256 signed requests (`X-Dots-Timestamp`, `X-Dots-Signature: hmac-sha256=<hex>`)
 *  3. Ed25519 asymmetric signed requests (`X-Dots-Timestamp`, `X-Dots-Signature: ed25519=<base64>`)
 *
 * Anti-replay window: ±300 seconds on signed timestamps.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_SKEW_MS = 5 * 60 * 1000

export const DEFAULT_BRIDGE_AUTH_FILE = path.join(os.homedir(), '.dsh', 'dots-bridge-auth.json')

/**
 * Load shared local bridge auth credentials (`dsh_dots_auth_token`, `dsh_dots_hmac_secret`)
 * from `~/.dsh/dots-bridge-auth.json` (or custom path). Never throws secret values in errors.
 */
export function loadBridgeAuthFile(filePath = DEFAULT_BRIDGE_AUTH_FILE, {
  ignoreMissing = true,
  ignorePermissionError = false,
  requireSecurePermissions = true,
} = {}) {
  try {
    const statInfo = fs.statSync(filePath)
    if (requireSecurePermissions && process.platform !== 'win32') {
      if (!statInfo.isFile()) {
        const err = new Error('Auth path is not a regular file')
        err.code = 'EINVAL'
        throw err
      }
      if ((statInfo.mode & 0o077) !== 0) {
        const err = new Error(`Auth file permissions are too open (mode ${(statInfo.mode & 0o777).toString(8)}); expected 600`)
        err.code = 'EACCES'
        err.codeDetail = 'AUTH_FILE_INSECURE_PERMISSIONS'
        throw err
      }
    }
    if (statInfo.size > 64 * 1024) {
      const err = new Error('Auth file exceeds maximum size')
      err.code = 'E2BIG'
      throw err
    }
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const authToken = typeof parsed.dsh_dots_auth_token === 'string' && parsed.dsh_dots_auth_token.trim()
      ? parsed.dsh_dots_auth_token.trim()
      : (typeof parsed.authToken === 'string' && parsed.authToken.trim() ? parsed.authToken.trim() : null)
    const hmacSecret = typeof parsed.dsh_dots_hmac_secret === 'string' && parsed.dsh_dots_hmac_secret.trim()
      ? parsed.dsh_dots_hmac_secret.trim()
      : (typeof parsed.hmacSecret === 'string' && parsed.hmacSecret.trim() ? parsed.hmacSecret.trim() : null)
    const bridgePubkey = typeof parsed.dsh_dots_bridge_pubkey === 'string' && parsed.dsh_dots_bridge_pubkey.trim()
      ? parsed.dsh_dots_bridge_pubkey.trim()
      : null
    return {
      dsh_dots_auth_token: authToken,
      dsh_dots_hmac_secret: hmacSecret,
      ...(bridgePubkey ? { dsh_dots_bridge_pubkey: bridgePubkey } : {}),
    }
  } catch (err) {
    if (ignoreMissing && err?.code === 'ENOENT') return null
    if (ignorePermissionError && (err?.code === 'EPERM' || (err?.code === 'EACCES' && err?.codeDetail !== 'AUTH_FILE_INSECURE_PERMISSIONS'))) return null
    const detail = err?.codeDetail === 'AUTH_FILE_INSECURE_PERMISSIONS'
      ? 'insecure permissions (expected 0600)'
      : (err?.code || 'READ_ERROR')
    throw new Error(`Failed to read bridge auth file (${filePath}): ${detail}`)
  }
}

/**
 * Atomically persist shared local bridge auth credentials with strict `0o600` permissions.
 */
export function saveBridgeAuthFileAtomic(filePath = DEFAULT_BRIDGE_AUTH_FILE, secrets = {}) {
  const target = path.resolve(filePath)
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const doc = {
    version: 1,
    ...(secrets.dsh_dots_auth_token ? { dsh_dots_auth_token: String(secrets.dsh_dots_auth_token) } : {}),
    ...(secrets.dsh_dots_hmac_secret ? { dsh_dots_hmac_secret: String(secrets.dsh_dots_hmac_secret) } : {}),
    ...(secrets.dsh_dots_bridge_pubkey ? { dsh_dots_bridge_pubkey: String(secrets.dsh_dots_bridge_pubkey) } : {}),
    updated_at: new Date().toISOString(),
  }

  const tmpPath = path.join(dir, `.${path.basename(target)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`)
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, target)
    fs.chmodSync(target, 0o600)
  } catch (err) {
    try { fs.unlinkSync(tmpPath) } catch {}
    throw new Error(`Failed to write bridge auth file (${target}): ${err?.code || 'WRITE_ERROR'}`)
  }
  return target
}

/**
 * Resolve or generate cryptographically strong `dsh_dots_auth_token` (32B hex) +
 * `dsh_dots_hmac_secret` (32B hex), persisting strictly to `authFile` (`0o600`) when requested.
 */
export function ensureBridgeAuth({
  authFile = DEFAULT_BRIDGE_AUTH_FILE,
  existing = {},
  generateIfMissing = false,
  persist = false,
  ignorePermissionError = false,
} = {}) {
  const fromFile = loadBridgeAuthFile(authFile, { ignoreMissing: true, ignorePermissionError }) || {}
  let authToken = (typeof existing.dsh_dots_auth_token === 'string' && existing.dsh_dots_auth_token.trim())
    ? existing.dsh_dots_auth_token.trim()
    : (fromFile.dsh_dots_auth_token || null)
  let hmacSecret = (typeof existing.dsh_dots_hmac_secret === 'string' && existing.dsh_dots_hmac_secret.trim())
    ? existing.dsh_dots_hmac_secret.trim()
    : (fromFile.dsh_dots_hmac_secret || null)
  const bridgePubkey = (typeof existing.dsh_dots_bridge_pubkey === 'string' && existing.dsh_dots_bridge_pubkey.trim())
    ? existing.dsh_dots_bridge_pubkey.trim()
    : (fromFile.dsh_dots_bridge_pubkey || null)

  let generatedAuthToken = false
  let generatedHmacSecret = false

  if (generateIfMissing) {
    if (!authToken) {
      authToken = crypto.randomBytes(32).toString('hex')
      generatedAuthToken = true
    }
    if (!hmacSecret) {
      hmacSecret = crypto.randomBytes(32).toString('hex')
      generatedHmacSecret = true
    }
  }

  const generated = generatedAuthToken || generatedHmacSecret
  let persisted = false
  if (persist && (authToken || hmacSecret || bridgePubkey)) {
    const existingPubkey = fromFile.dsh_dots_bridge_pubkey || null
    const fileMatches = Boolean(
      fromFile.dsh_dots_auth_token === authToken
      && fromFile.dsh_dots_hmac_secret === hmacSecret
      && existingPubkey === (bridgePubkey || null)
      && fs.existsSync(authFile),
    )
    if (generated || !fileMatches) {
      saveBridgeAuthFileAtomic(authFile, {
        dsh_dots_auth_token: authToken,
        dsh_dots_hmac_secret: hmacSecret,
        ...(bridgePubkey ? { dsh_dots_bridge_pubkey: bridgePubkey } : {}),
      })
      persisted = true
    }
  }

  return {
    dsh_dots_auth_token: authToken,
    dsh_dots_hmac_secret: hmacSecret,
    ...(bridgePubkey ? { dsh_dots_bridge_pubkey: bridgePubkey } : {}),
    loadedFromFile: Boolean(fromFile.dsh_dots_auth_token || fromFile.dsh_dots_hmac_secret),
    generated,
    persisted,
  }
}

/**
 * Constant-time string comparison (hashes both inputs with SHA-256 first to avoid length-oracle leaks,
 * then compares exact byte buffers as well when lengths match).
 */
export function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  const hashA = crypto.createHash('sha256').update(bufA).digest()
  const hashB = crypto.createHash('sha256').update(bufB).digest()
  const hashMatch = crypto.timingSafeEqual(hashA, hashB)
  if (!hashMatch || bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function buildSignatureCanonical({ method = 'GET', path = '/', timestamp = '', bodyHash = '' }) {
  return `${String(method).toUpperCase()}\n${String(path)}\n${String(timestamp)}\n${String(bodyHash)}`
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input ?? '').digest('hex')
}

export function signHmacRequest({ secret, method, path, body = '', timestamp = String(Date.now()) }) {
  const bodyHash = sha256Hex(body)
  const canonical = buildSignatureCanonical({ method, path, timestamp, bodyHash })
  const sig = crypto.createHmac('sha256', secret).update(canonical).digest('hex')
  return {
    'x-dots-timestamp': timestamp,
    'x-dots-signature': `hmac-sha256=${sig}`,
  }
}

export function signEd25519Request({ privateKeyPem, method, path, body = '', timestamp = String(Date.now()) }) {
  const bodyHash = sha256Hex(body)
  const canonical = buildSignatureCanonical({ method, path, timestamp, bodyHash })
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKeyPem).toString('base64')
  return {
    'x-dots-timestamp': timestamp,
    'x-dots-signature': `ed25519=${sig}`,
  }
}

export class RequestAuthenticator {
  /**
   * @param {{
   *   getBearerToken?: () => string | null,
   *   getHmacSecret?: () => string | null,
   *   getEd25519PublicKey?: () => string | null,
   *   nowFn?: () => number,
   *   maxSkewMs?: number,
   * }} opts
   */
  constructor(opts = {}) {
    this.getBearerToken = opts.getBearerToken || (() => null)
    this.getHmacSecret = opts.getHmacSecret || (() => null)
    this.getEd25519PublicKey = opts.getEd25519PublicKey || (() => null)
    this.nowFn = opts.nowFn || (() => Date.now())
    this.maxSkewMs = opts.maxSkewMs ?? MAX_SKEW_MS
  }

  /**
   * Verify an incoming HTTP or WebSocket upgrade request.
   * @returns {{ ok: boolean, method?: string, error?: string }}
   */
  verify(req, rawBody = '') {
    const headers = req?.headers || {}
    const authHeader = String(headers.authorization || '').trim()
    const sigHeader = String(headers['x-dots-signature'] || '').trim()
    const tsHeader = String(headers['x-dots-timestamp'] || '').trim()

    const expectedBearer = this.getBearerToken()
    const expectedHmac = this.getHmacSecret()
    const expectedPubKey = this.getEd25519PublicKey()

    if (!expectedBearer && !expectedHmac && !expectedPubKey) {
      return { ok: false, error: 'server_auth_not_configured' }
    }

    // 1. Signed headers (HMAC-SHA256 or Ed25519)
    if (sigHeader) {
      const tsNum = Number(tsHeader)
      if (!Number.isFinite(tsNum) || Math.abs(this.nowFn() - tsNum) > this.maxSkewMs) {
        return { ok: false, error: 'invalid_or_expired_timestamp' }
      }
      const method = String(req.method || 'GET').toUpperCase()
      const reqPath = String(req.url || '/')
      const bodyHash = sha256Hex(rawBody)
      const canonical = buildSignatureCanonical({ method, path: reqPath, timestamp: tsHeader, bodyHash })

      if (sigHeader.startsWith('hmac-sha256=')) {
        if (!expectedHmac) return { ok: false, error: 'hmac_not_configured' }
        const provided = sigHeader.slice('hmac-sha256='.length).trim()
        const expected = crypto.createHmac('sha256', expectedHmac).update(canonical).digest('hex')
        if (safeEqualString(provided, expected)) {
          return { ok: true, method: 'hmac-sha256' }
        }
        return { ok: false, error: 'invalid_hmac_signature' }
      }

      if (sigHeader.startsWith('ed25519=')) {
        if (!expectedPubKey) return { ok: false, error: 'ed25519_not_configured' }
        const provided = sigHeader.slice('ed25519='.length).trim()
        try {
          const ok = crypto.verify(
            null,
            Buffer.from(canonical, 'utf8'),
            expectedPubKey,
            Buffer.from(provided, 'base64'),
          )
          if (ok) return { ok: true, method: 'ed25519' }
        } catch {
          return { ok: false, error: 'invalid_ed25519_signature' }
        }
        return { ok: false, error: 'invalid_ed25519_signature' }
      }

      return { ok: false, error: 'unsupported_signature_scheme' }
    }

    // 2. Constant-time Bearer token
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      if (!expectedBearer) return { ok: false, error: 'bearer_not_configured' }
      const provided = authHeader.slice(7).trim()
      if (provided && safeEqualString(provided, expectedBearer)) {
        return { ok: true, method: 'bearer' }
      }
      return { ok: false, error: 'invalid_bearer_token' }
    }

    return { ok: false, error: 'missing_credentials' }
  }
}
