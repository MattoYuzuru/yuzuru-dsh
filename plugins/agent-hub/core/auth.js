/**
 * Authentication & credential coordinator for Agent Hub.
 *
 * Bridges two auth models cleanly with DeepSeek Harness 0.2.2-rc.5:
 *  1. API keys / subscription plan keys (`apiKeyEnv`): stored ONLY through
 *     `ctx.credentials.set(ref, value)` / `unset(ref)` / `describe(ref)` — never in YAML.
 *  2. CLI subscription logins (`agy acp --login`, `claude auth login`, `codex login`, ...):
 *     launches the native login flow under `ctx.subprocess.spawn`, captures any auth URL /
 *     device code emitted by the CLI (stripping ANSI escape codes & trailing punctuation),
 *     preserves running logins across unrelated config hot-reloads via shared root state,
 *     and optionally registers flows on `ctx.authorization`.
 */

import { getService } from './policy.js'

const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g
const ANSI_CSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g
const URL_RE = /https?:\/\/[^\s"'<>`]+/g
const CODE_RE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/
const STDERR_TAIL_BYTES = 16 * 1024

/** Strip ANSI CSI/OSC control sequences from CLI output. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
}

/** Extract the latest clean HTTP(S) URL from CLI output, stripping ANSI codes and trailing sentence punctuation. */
export function extractAuthUrl(output) {
  const clean = stripAnsi(output)
  const urls = clean.match(URL_RE)
  if (!urls || urls.length === 0) return undefined
  let candidate = urls[urls.length - 1]
  // Trim trailing sentence/bracket punctuation, preserving balanced parentheses in URLs.
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1]
    if (/[.,;:!?}\]]/.test(last)) {
      candidate = candidate.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (candidate.match(/\(/g) ?? []).length
      const closes = (candidate.match(/\)/g) ?? []).length
      if (closes > opens) {
        candidate = candidate.slice(0, -1)
        continue
      }
    }
    break
  }
  return candidate || undefined
}

/** Extract an OAuth device code (`XXXX-XXXX` / `XXXX-XXXXX`) from ANSI-cleaned CLI output. */
export function extractDeviceCode(output) {
  const match = CODE_RE.exec(stripAnsi(output))
  return match ? match[0] : undefined
}

export class AuthManager {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.activeLogins = options.activeLogins ?? new Map()
    this.sharedLogins = options.sharedLogins ?? new Map()
    this.flowDisposers = []
  }

  /** Whether any CLI login subprocess is currently active or verifying. */
  hasActiveLogins() {
    for (const state of this.activeLogins.values()) {
      if (state.status === 'running' || state.status === 'verifying') return true
    }
    return false
  }

  /** Describe credential state for a provider without ever exposing raw secrets. */
  async describeCredential(providerConfig) {
    if (!providerConfig.apiKeyEnv) return { required: false, configured: false }
    const creds = getService(this.ctx, 'credentials')
    if (creds && typeof creds.describe === 'function') {
      try {
        const info = await creds.describe(providerConfig.apiKeyEnv)
        return {
          required: providerConfig.driver === 'openai-compat',
          ref: providerConfig.apiKeyEnv,
          configured: Boolean(info?.configured),
          source: info?.source,
          writable: Boolean(info?.writable),
          masked: info?.masked,
        }
      } catch {
        // Fall through to resolve check.
      }
    }
    if (creds && typeof creds.resolve === 'function') {
      const hit = await creds.resolve(providerConfig.apiKeyEnv).catch(() => undefined)
      return {
        required: providerConfig.driver === 'openai-compat',
        ref: providerConfig.apiKeyEnv,
        configured: Boolean(hit?.value),
        writable: typeof creds.set === 'function',
      }
    }
    return {
      required: providerConfig.driver === 'openai-compat',
      ref: providerConfig.apiKeyEnv,
      configured: Boolean(process.env[providerConfig.apiKeyEnv]),
      writable: false,
    }
  }

  /** Save an API key through `ctx.credentials.set` (never written to config YAML). */
  async saveApiKey(ref, value) {
    const creds = getService(this.ctx, 'credentials')
    if (!creds || typeof creds.set !== 'function') {
      throw new Error('Harness credentials service is not writable in this profile')
    }
    const trimmed = String(value ?? '').trim()
    if (!trimmed) throw new Error('API key cannot be empty')
    await creds.set(ref, trimmed)
    return this.describeCredential({ apiKeyEnv: ref, driver: 'openai-compat' })
  }

  /** Remove a stored API key through `ctx.credentials.unset`. */
  async clearApiKey(ref) {
    const creds = getService(this.ctx, 'credentials')
    if (!creds || typeof creds.unset !== 'function') {
      throw new Error('Harness credentials service is not writable in this profile')
    }
    await creds.unset(ref)
    return this.describeCredential({ apiKeyEnv: ref, driver: 'openai-compat' })
  }

  /**
   * Start a CLI subscription sign-in (`agy acp --login`, `claude auth login`, `codex login`, ...).
   * Returns immediately with any discovered auth URL / device code / output, while keeping
   * login progress observable via `getLoginStatus(providerId)`.
   */
  async startCliLogin(providerConfig, options = {}) {
    const id = providerConfig.id
    if (!providerConfig.command) {
      throw new Error(`${id}: no CLI command configured`)
    }
    if (!Array.isArray(providerConfig.loginArgs) || providerConfig.loginArgs.length === 0) {
      throw new Error(`${id}: this provider has no CLI login arguments configured`)
    }

    const existing = this.activeLogins.get(id)
    if (existing && (existing.status === 'running' || existing.status === 'verifying')) {
      return this.getLoginStatus(id)
    }
    if (this.sharedLogins.get(id)?.status === 'verifying') {
      return this.getLoginStatus(id)
    }

    this.sharedLogins.delete(id)
    const state = {
      id,
      status: 'running',
      command: `${providerConfig.command} ${providerConfig.loginArgs.join(' ')}`,
      url: undefined,
      code: undefined,
      output: '',
      error: undefined,
      startedAt: Date.now(),
      finishedAt: undefined,
      handle: undefined,
    }
    this.activeLogins.set(id, state)

    const env = providerConfig.env && Object.keys(providerConfig.env).length > 0
      ? { ...providerConfig.env }
      : undefined

    let handle
    try {
      handle = await this.ctx.subprocess.spawn({
        argv: [providerConfig.command, ...providerConfig.loginArgs],
        cwd: process.cwd(),
        ...(env ? { env } : {}),
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: providerConfig.graceMs ?? 5000,
      })
    } catch (error) {
      state.status = 'failed'
      state.error = error?.message ?? String(error)
      state.finishedAt = Date.now()
      this.sharedLogins.set(id, formatLoginState(state))
      this.activeLogins.delete(id)
      return this.getLoginStatus(id)
    }

    state.handle = handle
    const stdoutDec = new TextDecoder()
    const stderrDec = new TextDecoder()
    const appendWith = (dec) => (chunk) => {
      const text = typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true })
      state.output = `${state.output}${text}`.slice(-STDERR_TAIL_BYTES)
      const url = extractAuthUrl(state.output)
      if (url) state.url = url
      const code = extractDeviceCode(state.output)
      if (code) state.code = code
    }

    handle.stdout?.on('data', appendWith(stdoutDec))
    handle.stderr?.on('data', appendWith(stderrDec))

    const finishLogin = async (outcome) => {
      if (state.status !== 'running') return
      state.handle = undefined
      if (outcome?.exitCode !== 0) {
        const stderr = handle.collected?.stderr?.readFrom?.(0)?.text || outcome?.stderr || ''
        state.status = 'failed'
        state.error = stripAnsi(stderr || state.output || `Login exited with code ${outcome?.exitCode}`).trim().slice(-400)
        state.finishedAt = Date.now()
        this.sharedLogins.set(id, formatLoginState(state))
        this.activeLogins.delete(id)
        return
      }

      if (typeof options.onSuccess === 'function') {
        state.status = 'verifying'
        this.sharedLogins.set(id, formatLoginState(state))
        try {
          const verified = await options.onSuccess(id, state)
          if (state.status !== 'verifying') return
          if (verified && verified.ok === false) {
            state.status = 'failed'
            state.error = verified.error || 'Sign-in finished, but verification failed'
          } else {
            state.status = 'completed'
            if (verified?.warning) state.error = verified.warning
          }
        } catch (error) {
          if (state.status !== 'verifying') return
          state.status = 'failed'
          state.error = String(error?.message ?? error)
        }
        state.finishedAt = Date.now()
        this.sharedLogins.set(id, formatLoginState(state))
        this.activeLogins.delete(id)
        return
      }

      state.status = 'completed'
      state.finishedAt = Date.now()
      this.sharedLogins.set(id, formatLoginState(state))
      this.activeLogins.delete(id)
    }

    void handle.done.then(finishLogin).catch((error) => {
      if (state.status !== 'running' && state.status !== 'verifying') return
      state.status = 'failed'
      state.error = String(error?.message ?? error)
      state.finishedAt = Date.now()
      state.handle = undefined
      this.sharedLogins.set(id, formatLoginState(state))
      this.activeLogins.delete(id)
    })

    // Give the CLI a brief window (up to 1.5s) to emit an OAuth URL / device code or settle quickly.
    await new Promise((resolve) => {
      const deadline = setTimeout(resolve, 1500)
      const poll = setInterval(() => {
        if (state.url || state.code || (state.status !== 'running' && state.status !== 'verifying')) {
          clearTimeout(deadline)
          clearInterval(poll)
          resolve()
        }
      }, 100)
      deadline.unref?.()
      poll.unref?.()
    })

    return this.getLoginStatus(id)
  }

  cancelCliLogin(providerId) {
    const state = this.activeLogins.get(providerId)
    if (!state || (state.status !== 'running' && state.status !== 'verifying')) return false
    state.status = 'cancelled'
    state.finishedAt = Date.now()
    try { state.handle?.terminate?.() } catch {}
    state.handle = undefined
    this.sharedLogins.set(providerId, formatLoginState(state))
    this.activeLogins.delete(providerId)
    return true
  }

  getLoginStatus(providerId) {
    const state = this.activeLogins.get(providerId)
    if (state) return formatLoginState(state)
    const cached = this.sharedLogins.get(providerId)
    return cached ? { ...cached } : { status: 'idle' }
  }

  /**
   * Register optional `ctx.authorization` flows for API-key providers so Harness
   * authorization consumers can also drive key entry through the standard seam.
   */
  syncAuthorizationFlows(providers) {
    this.clearFlows()
    const auth = getService(this.ctx, 'authorization')
    const creds = getService(this.ctx, 'credentials')
    if (!auth || typeof auth.registerFlow !== 'function' || !creds) return

    for (const p of providers) {
      if (!p.apiKeyEnv || !/^[a-z0-9-]+$/.test(p.id)) continue
      try {
        const key = `agent-hub/${p.id}`
        const dispose = auth.registerFlow({
          key,
          label: p.displayName,
          methods: [{ id: 'api-key', label: `Enter ${p.apiKeyEnv}` }],
          run: async (session) => {
            const secret = await session.prompt({
              kind: 'secret',
              message: `Enter API key for ${p.displayName} (${p.apiKeyEnv})`,
            })
            const trimmed = String(secret ?? '').trim()
            if (typeof creds.set === 'function') {
              await creds.set(p.apiKeyEnv, trimmed)
            }
            if (typeof creds.modifyRecord === 'function') {
              try {
                await creds.modifyRecord(key, async () => ({ kind: 'api-key', key: trimmed }))
              } catch {
                // Best-effort record update; ref storage via `creds.set` already succeeded.
              }
            }
          },
        })
        if (typeof dispose === 'function') this.flowDisposers.push(dispose)
      } catch {
        // Ignore if another plugin already registered the same key or record grammar differs.
      }
    }
  }

  clearFlows() {
    const prev = this.flowDisposers
    this.flowDisposers = []
    for (const d of prev) {
      try { d() } catch {}
    }
  }

  /** Cancel all still-running CLI login subprocesses (used on genuine unload / forced dispose). */
  cancelAllRunningLogins() {
    for (const [id, state] of [...this.activeLogins.entries()]) {
      if (state.status === 'running') {
        this.cancelCliLogin(id)
      }
    }
  }

  /** Release authorization flows tied to this fiber while preserving running logins for reload adoption. */
  detach() {
    this.clearFlows()
  }

  async dispose() {
    this.clearFlows()
    this.cancelAllRunningLogins()
  }
}

function formatLoginState(state) {
  return {
    status: state.status,
    command: state.command,
    url: state.url,
    code: state.code,
    output: stripAnsi(state.output).slice(-800),
    error: state.error,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
  }
}
