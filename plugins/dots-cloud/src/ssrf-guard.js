/**
 * Shared SSRF / private-network guard.
 *
 * Security invariants:
 *  - Only `http:` and `https:` URLs without userinfo are allowed.
 *  - Localhost, single-label hostnames, `.local`, `.internal`, `.localhost`, `.home.arpa`
 *    and known metadata hostnames are blocked.
 *  - IPv4 and IPv6 literals are parsed to bytes and checked against loopback, RFC1918,
 *    link-local / cloud metadata, CGNAT, documentation, benchmarking, multicast, reserved,
 *    IPv4-mapped / IPv4-compatible IPv6, NAT64, 6to4 and Teredo forms.
 *  - DNS validation fails closed: empty answers, unparseable answers, or any private
 *    address in the answer set blocks the URL.
 *  - Redirect probing inspects `Location` headers manually so a public URL that redirects
 *    to a private/metadata address is rejected before being handed to a browser sidecar.
 */

import dns from 'node:dns/promises'
import net from 'node:net'

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'host.docker.internal',
  'host.containers.internal',
])

const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa']

function makeError(message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

function normalizeIpText(ip) {
  return String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
}

function ipv4IsBlocked(parts) {
  const [a, b, c] = parts
  if (a === 0) return true                              // 0.0.0.0/8
  if (a === 10) return true                             // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true     // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true                            // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true               // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true      // 172.16.0.0/12 (RFC1918 / container bridges)
  if (a === 192 && b === 168) return true               // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return true    // 192.88.99.0/24 (6to4 relay anycast)
  if (a === 198 && (b === 18 || b === 19)) return true  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true   // 198.51.100.0/24 (documentation)
  if (a === 203 && b === 0 && c === 113) return true    // 203.0.113.0/24 (documentation)
  if (a >= 224) return true                             // multicast / reserved / broadcast
  return false
}

function parseIpv6Bytes(input) {
  let s = normalizeIpText(input)
  if (!s || !net.isIPv6(s) || s.includes('%')) return null

  // Normalize embedded dotted IPv4 tail into two hex groups.
  const lastColon = s.lastIndexOf(':')
  if (lastColon >= 0) {
    const tail = s.slice(lastColon + 1)
    if (tail.includes('.')) {
      const octets = tail.split('.').map(Number)
      if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
      const hi = ((octets[0] << 8) | octets[1]).toString(16)
      const lo = ((octets[2] << 8) | octets[3]).toString(16)
      s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`
    }
  }

  const halves = s.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  let groups
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length
    if (missing < 0) return null
    groups = [...left, ...Array(missing).fill('0'), ...right]
  } else {
    groups = left
  }
  if (groups.length !== 8) return null

  const bytes = new Array(16).fill(0)
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null
    const value = Number.parseInt(groups[i], 16)
    bytes[i * 2] = (value >> 8) & 0xff
    bytes[i * 2 + 1] = value & 0xff
  }
  return bytes
}

function ipv6IsBlocked(input) {
  const bytes = parseIpv6Bytes(input)
  if (!bytes) return true // fail closed on malformed input

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) forms are blocked outright.
  const firstTenZero = bytes.slice(0, 10).every(b => b === 0)
  if (firstTenZero) return true
  if (bytes.slice(0, 12).every(b => b === 0)) return true // includes :: and ::1

  // NAT64 well-known prefix 64:ff9b::/96 (could embed private IPv4).
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return true

  // Only global unicast 2000::/3 is eligible; this already excludes fc00::/7,
  // fe80::/10, ff00::/8, 100::/64, 64:ff9b::/96 and other non-global space.
  if ((bytes[0] & 0xe0) !== 0x20) return true

  // 6to4 2002::/16, Teredo 2001:0000::/32, documentation 2001:db8::/32,
  // benchmarking 2001:2::/48, ORCHID 2001:10::/28 and 2001:20::/28, 3fff::/20.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true
  if (bytes[0] === 0x20 && bytes[1] === 0x01) {
    const g2 = (bytes[2] << 8) | bytes[3]
    if (g2 === 0x0000) return true // Teredo
    if (g2 === 0x0db8) return true // documentation
    if (g2 === 0x0002 && bytes[4] === 0 && bytes[5] === 0) return true // benchmarking
    if (g2 === 0x0010) return true // ORCHID
    if (g2 === 0x0020) return true // ORCHIDv2
  }
  if (bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2] & 0xf0) === 0) return true // 3fff::/20 documentation
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x01) return true // 2001:1::/32 special
  return false
}

/**
 * Returns true when `ip` is NOT a public unicast address (or is unparseable).
 */
export function isPrivateOrReservedIp(ip) {
  const clean = normalizeIpText(ip)
  if (!clean) return true
  if (net.isIPv4(clean)) {
    return ipv4IsBlocked(clean.split('.').map(Number))
  }
  if (clean.includes(':')) {
    return ipv6IsBlocked(clean)
  }
  return true
}

export function isLoopbackHostname(host) {
  const h = normalizeIpText(host).replace(/^\[|\]$/g, '').replace(/\.$/g, '')
  if (!h) return false
  if (h === 'localhost' || h === '::1') return true
  if (net.isIPv4(h)) return h.split('.')[0] === '127'
  return false
}

function normalizeHostname(host) {
  return String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/g, '')
}

/**
 * Validate a URL against SSRF rules, resolving DNS when a lookup function is available.
 * Pass `{ dnsLookup: null }` only for offline literal/hostname checks (tests, config validation).
 */
export async function assertSafePublicUrl(urlStr, { dnsLookup = undefined } = {}) {
  let parsed
  try {
    parsed = new URL(String(urlStr))
  } catch {
    throw makeError(`Invalid URL: ${urlStr}`, 'SSRF_INVALID_URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw makeError(`Blocked non-HTTP(S) scheme: ${parsed.protocol}`, 'SSRF_BLOCKED_SCHEME')
  }
  if (parsed.username || parsed.password) {
    throw makeError('Blocked URL containing userinfo credentials', 'SSRF_BLOCKED_USERINFO')
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const host = normalizeHostname(rawHost)
  if (!host || host.includes('%')) {
    throw makeError(`Blocked internal/reserved hostname: ${rawHost}`, 'SSRF_BLOCKED_HOST')
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    throw makeError(`Blocked internal/reserved hostname: ${host}`, 'SSRF_BLOCKED_HOST')
  }

  const ipCandidate = rawHost.replace(/^\[|\]$/g, '')
  if (net.isIP(ipCandidate)) {
    if (isPrivateOrReservedIp(ipCandidate)) {
      throw makeError(`Blocked private/loopback/link-local IP: ${ipCandidate}`, 'SSRF_BLOCKED_IP')
    }
    return parsed.toString()
  }

  // Single-label hostnames cover Docker service names (`steel-browser`, `telegram-mcp`,
  // intranet names) and cannot be distinguished from internal DNS without a public suffix.
  if (!host.includes('.')) {
    throw makeError(`Blocked internal/single-label hostname: ${host}`, 'SSRF_BLOCKED_HOST')
  }

  const effectiveLookup = dnsLookup === null
    ? null
    : (typeof dnsLookup === 'function' ? dnsLookup : ((name) => dns.lookup(name, { all: true })))

  if (effectiveLookup) {
    let records
    try {
      records = await effectiveLookup(host)
    } catch {
      throw makeError(`DNS resolution failed for host: ${host}`, 'SSRF_DNS_LOOKUP_FAILED')
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw makeError(`DNS resolution returned no records for host: ${host}`, 'SSRF_DNS_NO_RECORDS')
    }
    for (const rec of records) {
      const ip = typeof rec === 'string' ? rec : (rec && typeof rec === 'object' ? rec.address : null)
      if (!ip || typeof ip !== 'string' || isPrivateOrReservedIp(ip)) {
        throw makeError(`Blocked DNS resolution to private/reserved IP (${host} -> ${ip || 'unknown'})`, 'SSRF_BLOCKED_DNS_IP')
      }
    }
  }

  return parsed.toString()
}

/**
 * Follow redirects manually using an injected fetch implementation, validating every hop.
 * Fails closed when the probe cannot be completed. Returns the final validated URL.
 */
export async function validateRedirectChain(startUrl, {
  fetchFn = globalThis.fetch,
  dnsLookup = undefined,
  maxRedirects = 5,
  timeoutMs = 10_000,
  signal = null,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw makeError('Redirect probe fetch implementation is unavailable', 'SSRF_REDIRECT_PROBE_FAILED')
  }
  let current = await assertSafePublicUrl(startUrl, { dnsLookup })
  const visited = new Set()

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (visited.has(current)) {
      throw makeError('Blocked redirect loop while validating URL', 'SSRF_REDIRECT_LOOP')
    }
    visited.add(current)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let res
    try {
      res = await fetchFn(current, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          accept: 'text/html,application/xhtml+xml,*/*;q=0.5',
          'user-agent': 'dsh-dots-cloud-ssrf-preflight/1.0',
        },
      })
    } catch {
      throw makeError('Redirect probe failed before scraping', 'SSRF_REDIRECT_PROBE_FAILED')
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const status = Number(res?.status ?? 0)
    if (status >= 300 && status < 400) {
      let location = null
      try { location = res.headers?.get?.('location') ?? null } catch {}
      try { res.body?.cancel?.() } catch {}
      if (!location) return { url: current, hops: hop, redirects: [...visited] }
      if (hop === maxRedirects) {
        throw makeError(`Blocked URL exceeding maxRedirects (${maxRedirects})`, 'SSRF_TOO_MANY_REDIRECTS')
      }
      let nextUrl
      try {
        nextUrl = new URL(String(location), current).toString()
      } catch {
        throw makeError('Blocked malformed redirect Location header', 'SSRF_INVALID_REDIRECT')
      }
      current = await assertSafePublicUrl(nextUrl, { dnsLookup })
      continue
    }

    try { res?.body?.cancel?.() } catch {}
    return { url: current, hops: hop, redirects: [...visited] }
  }

  throw makeError(`Blocked URL exceeding maxRedirects (${maxRedirects})`, 'SSRF_TOO_MANY_REDIRECTS')
}
