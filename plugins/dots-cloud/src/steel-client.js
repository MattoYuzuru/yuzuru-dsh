/**
 * Steel Browser CDP / REST Client with strict `maxSessions = 2`, SSRF Guard, and Auto-Reap.
 *
 * Security & Resource Invariants:
 *  - Hard session concurrency cap: `maxSessions = 2` enforced even under concurrent
 *    `createSession()` calls (slot reservation before the HTTP request).
 *  - SSRF Guard (see `src/ssrf-guard.js`) blocks non-HTTP(S) schemes, userinfo, localhost,
 *    loopback, RFC1918 private subnets, link-local / cloud metadata, CGNAT, documentation /
 *    benchmarking / reserved ranges, alternate IPv4/IPv6 forms (IPv4-mapped, IPv4-compatible,
 *    NAT64, 6to4, Teredo), single-label hostnames and DNS answers containing private IPs.
 *  - Redirect probe: every redirect hop is validated manually before the URL is handed to
 *    the Steel sidecar, using DNS-pinned probe requests (no separate resolving fetch).
 *    Chromium still performs its own navigation/DNS lookup, so egress restrictions are
 *    enforced at the network layer: deploy/firewall-guard.sh drops private/metadata
 *    destinations from the browser_egress subnet and compose isolates the sidecar there.
 *  - Auto-reap timer forcibly releases sessions on timeout so Chromium tabs never leak memory.
 *  - All HTTP response bodies are read through bounded readers.
 */

import { readResponseJsonBounded, readResponseTextBounded } from './http-utils.js'
import { renderPublicText } from './steel-render.js'
import {
  assertSafePublicUrl,
  isPrivateOrReservedIp,
  resolveSafePublicUrl,
  validateRedirectChain,
} from './ssrf-guard.js'

export { isPrivateOrReservedIp, assertSafePublicUrl }

export class SteelBrowserClient {
  /**
   * @param {{
   *   baseUrl?: string,
   *   maxSessions?: number,
   *   sessionTimeoutMs?: number,
   *   requestTimeoutMs?: number,
   *   fetchFn?: typeof fetch,
   *   redirectProbeRequest?: (ctx: any) => Promise<{ status: number, location?: string|null }>,
   *   readPageRequest?: (ctx: any) => Promise<any>,
   *   validateRedirects?: boolean,
   *   dnsLookup?: ((host: string) => Promise<any[]>) | null,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '')
    this.maxSessions = Math.max(1, Math.min(2, Number(opts.maxSessions ?? 2) || 2))
    this.sessionTimeoutMs = Number(opts.sessionTimeoutMs ?? 180_000)
    this.requestTimeoutMs = Number(opts.requestTimeoutMs ?? 30_000)
    this.fetchFn = opts.fetchFn || globalThis.fetch
    this.redirectProbeRequest = opts.redirectProbeRequest || null
    this.readPageRequest = opts.readPageRequest
    this.validateRedirects = opts.validateRedirects !== false
    this.dnsLookup = opts.dnsLookup === null
      ? null
      : (opts.dnsLookup || ((host) => import('node:dns/promises').then(d => d.default.lookup(host, { all: true }))))

    /** @type {Map<string, { id: string, createdAtMs: number, timer: any, released: boolean }>} */
    this.activeSessions = new Map()
    this._pendingCreates = 0
  }

  get activeSessionCount() {
    return this.activeSessions.size
  }

  async createSession({ timeoutMs = this.sessionTimeoutMs, signal } = {}) {
    if (this.activeSessions.size + this._pendingCreates >= this.maxSessions) {
      const err = new Error(`Steel Browser maxSessions (${this.maxSessions}) reached`)
      err.code = 'STEEL_MAX_SESSIONS'
      throw err
    }
    this._pendingCreates += 1

    const controller = new AbortController()
    const reqTimer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    let sessionId
    let data
    try {
      const res = await this.fetchFn(`${this.baseUrl}/v1/sessions`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timeout: timeoutMs }),
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      })
      if (!res.ok) {
        const txt = await readResponseTextBounded(res, 4096).catch(() => '')
        throw new Error(`Steel createSession HTTP ${res.status}: ${txt.slice(0, 200)}`)
      }
      data = await readResponseJsonBounded(res, 256 * 1024)
      sessionId = data && (data.id ?? data.sessionId)
      if (sessionId === undefined || sessionId === null || String(sessionId).trim() === '') {
        throw new Error('Steel createSession response did not include a session id')
      }
      sessionId = String(sessionId)
    } finally {
      clearTimeout(reqTimer)
      this._pendingCreates -= 1
    }

    const reapTimer = setTimeout(() => {
      this.releaseSession(sessionId, 'auto_reap_timeout').catch(() => {})
    }, Math.max(1, Number(timeoutMs) || this.sessionTimeoutMs))
    reapTimer.unref?.()

    this.activeSessions.set(sessionId, {
      id: sessionId,
      createdAtMs: Date.now(),
      timer: reapTimer,
      released: false,
    })

    return {
      id: sessionId,
      websocketUrl: data.websocketUrl || data.cdpUrl || null,
      raw: data,
    }
  }

  async releaseSession(sessionId, reason = 'released') {
    if (!sessionId) return { id: sessionId, released: false }
    const entry = this.activeSessions.get(sessionId)
    if (entry) {
      clearTimeout(entry.timer)
      this.activeSessions.delete(sessionId)
      if (entry.released) return { id: sessionId, alreadyReleased: true }
      entry.released = true
    }

    try {
      const controller = new AbortController()
      const t = setTimeout(() => controller.abort(), 5000)
      try {
        await this.fetchFn(`${this.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/release`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason }),
          signal: controller.signal,
        })
      } finally {
        clearTimeout(t)
      }
    } catch {
      // Best-effort release even if Steel container restarted
    }

    return { id: sessionId, released: true, reason }
  }

  /**
   * Scrape / render a public web page via Steel Browser after passing the SSRF Guard
   * and manual redirect validation. Always acquires within `maxSessions` and auto-releases.
   */
  async scrape(urlStr, { format = 'markdown', timeoutMs = this.sessionTimeoutMs, signal = null } = {}) {
    let info = await resolveSafePublicUrl(urlStr, { dnsLookup: this.dnsLookup })

    if (this.validateRedirects) {
      const chain = await validateRedirectChain(info.url, {
        dnsLookup: this.dnsLookup,
        maxRedirects: 5,
        timeoutMs: this.requestTimeoutMs,
        signal,
        requestFn: this.redirectProbeRequest || undefined,
      })
      info = await resolveSafePublicUrl(chain.url, { dnsLookup: this.dnsLookup })
    }
    const safeUrl = info.url

    const session = await this.createSession({ timeoutMs })
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
      const onAbort = () => controller.abort()
      if (signal) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        const res = await this.fetchFn(`${this.baseUrl}/v1/scrape`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            url: safeUrl,
            format: [format],
            sessionId: session.id,
          }),
          signal: controller.signal,
        })
        if (!res.ok) {
          const txt = await readResponseTextBounded(res, 4096).catch(() => '')
          throw new Error(`Steel scrape HTTP ${res.status}: ${txt.slice(0, 200)}`)
        }
        const data = await readResponseJsonBounded(res, 8 * 1024 * 1024)
        return {
          url: safeUrl,
          sessionId: session.id,
          content: data?.content?.[format] ?? data?.content ?? data?.markdown ?? data?.text ?? '',
          metadata: data?.metadata ?? {},
          // Security invariant: scraped web content is ALWAYS T3_EXTERNAL_UNTRUSTED.
          // This trust tier is intentional (not a secret) and must not be removed or lowered.
          trustTier: 'T3_EXTERNAL_UNTRUSTED',
        }
      } finally {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
    } finally {
      await this.releaseSession(session.id, 'scrape_complete')
    }
  }

  /** Read with scoped CDP interception. Never fall back to an unrestricted scrape. */
  async readPublicText(url, { assertUrl, signal }) {
    assertUrl(url)
    if (!this.dnsLookup) throw new Error('Public browser requires DNS validation')
    const done = new AbortController()
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(this.requestTimeoutMs, this.sessionTimeoutMs, 60_000)))
    const deadline = AbortSignal.any([done.signal, timeout, ...(signal ? [signal] : [])])
    const session = await this.createSession({ signal: deadline })
    try {
      deadline.throwIfAborted()
      // OS DNS lookups cannot be cancelled. Stop waiting at the deadline, then
      // recheck the signal before every connection in the renderer.
      return await Promise.race([
        renderPublicText({
          url, assertUrl, signal: deadline, baseUrl: this.baseUrl, websocketUrl: session.websocketUrl,
          dnsLookup: this.dnsLookup, request: this.readPageRequest,
        }),
        new Promise((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true })),
      ])
    } finally {
      done.abort()
      if (this.activeSessions.has(session.id)) await this.releaseSession(session.id, 'public_read_complete')
    }
  }

  async reapAll(reason = 'shutdown') {
    const ids = [...this.activeSessions.keys()]
    await Promise.all(ids.map(id => this.releaseSession(id, reason)))
  }
}
