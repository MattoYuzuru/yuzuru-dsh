// Public Sign in with ChatGPT client for the owner's Dots Cloud installation.
// All discovery and token traffic is pinned. No application or partner key.
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { beforeAbort, readResponseJsonBounded } from '../http-utils.js'
import { checkedProfile, failure } from './records.js'

const issuer = 'https://auth.openai.com'
const endpoint = issuer + '/api/accounts/oauth/token'
const authorization = issuer + '/api/accounts/authorize'
export const resource = 'https://api.openai.com/v1'
const permissions = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']
const challenge = () => randomBytes(32).toString('base64url')
const opaque = input => typeof input === 'string' && input.length > 0 && input.length <= 32768 && !/\s/.test(input)
const opts = { redirect: 'error', credentials: 'omit', cache: 'no-store' }

async function json(fetchFn, url, init = {}) {
  const timeout = AbortSignal.timeout(15_000)
  const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout
  return beforeAbort(signal, async () => {
    const res = await fetchFn(url, { ...opts, ...init, signal })
    if (!res.ok || res.redirected || (res.url && res.url !== url)) {
      await res.body?.cancel()
      throw failure()
    }
    return readResponseJsonBounded(res, 512 * 1024)
  })
}

function form(fields) {
  return {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  }
}

async function discovery(fetchFn) {
  const info = await json(fetchFn, issuer + '/.well-known/openid-configuration')
  if (info.issuer !== issuer || info.jwks_uri !== issuer + '/.well-known/jwks.json' ||
    info.authorization_endpoint !== authorization || info.token_endpoint !== endpoint) throw failure()
  return info
}

function tokenRecord(data, now, prior) {
  const scope = data.scope === undefined ? prior?.scope : data.scope
  if (typeof scope !== 'string' || !['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']
    .every(value => scope.split(/\s+/).includes(value))) throw failure('plan_permission')
  if (!opaque(data.access_token) || !opaque(data.refresh_token) || !/^bearer$/i.test(data.token_type) ||
    !Number.isSafeInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 86400) throw failure()
  return {
    scope, access: data.access_token, refresh: data.refresh_token,
    expires: now + data.expires_in * 1000, earliest: Number.isSafeInteger(data.earliest_refresh_at) ? data.earliest_refresh_at * 1000 : 0,
    idToken: prior?.idToken,
  }
}

export async function catalog(fetchFn, credentials, signal) {
  const data = await json(fetchFn, resource + '/models', { headers: { authorization: 'Bearer ' + credentials.access }, signal })
  if (!Array.isArray(data.models)) throw failure()
  const seen = new Set()
  const models = []
  const exposed = value => [credentials.access, credentials.refresh, credentials.idToken]
    .some(secret => secret && value.includes(secret))
  for (const item of data.models) {
    if (item?.visibility !== 'list' || typeof item.slug !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(item.slug)
      || exposed(item.slug) || seen.has(item.slug)) continue
    seen.add(item.slug)
    const display = typeof item.display_name === 'string' && /^[\p{L}\d +()._-]{1,64}$/u.test(item.display_name)
      && !exposed(item.display_name)
    models.push({ slug: item.slug, title: display ? item.display_name : item.slug })
  }
  return models.slice(0, 100)
}

// Login runs only in the operator's separate interactive CLI. authorizeUrl is
// used solely for an HTTP redirect and is never printed or written to disk.
export function beginSignIn({ records, alias, port, ownerId, fetchFn = fetch, now = Date.now, jose }) {
  checkedProfile(alias)
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[1-9]\d{0,15}$/.test(String(ownerId))) throw failure()
  const saved = records.read(alias)
  if (saved && saved.owner !== String(ownerId)) throw failure()
  const pending = { state: challenge(), nonce: challenge(), verifier: challenge(), deadline: now() + 180_000 }
  const redirect = 'http://127.0.0.1:' + port + '/auth/callback'
  const params = new URLSearchParams({
    client_id: saved?.client ?? 'dynamic_agent_client',
    ...(!saved && { agent_name_hint: 'Dots Cloud' }),
    ext_agent_host_id: records.hostId, response_type: 'code', redirect_uri: redirect,
    resource, scope: permissions.join(' '), nonce: pending.nonce, state: pending.state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'),
  })
  let used = false
  return {
    authorizeUrl: authorization + '?' + params,
    async finish(query, confirm) {
      const field = name => {
        if (query.getAll(name).length > 1) throw failure()
        return query.get(name)
      }
      if (used || now() >= pending.deadline || field('state') !== pending.state) throw failure()
      used = true
      const code = field('code')
      const client = field('client_id') ?? saved?.client
      if (query.has('error') || !opaque(code) || !client || client === 'dynamic_agent_client' ||
        !/^[a-zA-Z0-9_.-]{8,180}$/.test(client) || (saved && client !== saved.client)) throw failure()
      const info = await discovery(fetchFn)
      const grants = await json(fetchFn, endpoint, form({
        grant_type: 'authorization_code', client_id: client, code, code_verifier: pending.verifier,
        redirect_uri: redirect, resource,
      }))
      const credentials = tokenRecord(grants, now())
      if (!opaque(grants.id_token)) throw failure()
      const keys = await json(fetchFn, info.jwks_uri)
      const lib = jose ?? await import('jose')
      const { payload } = await lib.jwtVerify(grants.id_token, lib.createLocalJWKSet(keys), {
        issuer, audience: client, algorithms: ['RS256', 'ES256'], clockTolerance: 5,
        currentDate: new Date(now()), requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'nonce'],
      })
      const subject = payload.sub
      if (payload.nonce !== pending.nonce || !opaque(subject) || (saved && subject !== saved.subject)
        || (payload.azp && payload.azp !== client) || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== client)
        || payload.iat > Math.floor(now() / 1000) + 5 || now() > pending.deadline) throw failure()
      credentials.idToken = grants.id_token
      if (typeof confirm !== 'function' || !await confirm() || now() >= pending.deadline) throw failure()
      const models = await catalog(fetchFn, credentials)
      await records.update(alias, prior => {
        if (now() >= pending.deadline || prior?.version !== saved?.version || prior?.client !== saved?.client ||
          records.list().some(label => label !== alias && records.read(label).client === client)) throw failure()
        return {
          version: randomUUID(), session: randomUUID(), client, subject, owner: String(ownerId),
          credentials, models, catalogAt: now(), uses: prior?.uses ?? [],
        }
      })
      return { alias, models: models.map(m => m.slug) }
    },
  }
}

// Never refresh in parallel with another process. Keep a single active token
// generation per registration, replacing access and renewal credentials together.
export async function renew(row, { fetchFn, now, signal }) {
  if (!row?.credentials) throw failure()
  if (row.credentials.expires - now() > 60_000 || row.credentials.earliest > now()) {
    if (row.credentials.expires <= now()) throw failure()
    return row
  }
  const grants = await json(fetchFn, endpoint, {
    ...form({ grant_type: 'refresh_token', client_id: row.client, refresh_token: row.credentials.refresh, resource }), signal,
  })
  return { ...row, version: randomUUID(), credentials: tokenRecord(grants, now(), row.credentials) }
}

export async function signOut(records, alias, fetchFn = fetch) {
  let active
  await records.update(alias, old => {
    if (!old) throw failure()
    active = old
    return { client: old.client, subject: old.subject, owner: old.owner, uses: old.uses, version: randomUUID() }
  })
  if (!active.credentials) return true
  // Local sign-out always wins. Failure to confirm revocation must be visible.
  for (const wait of [0, 300, 900]) {
    if (wait) await sleep(wait)
    try {
      const info = await discovery(fetchFn)
      const url = new URL(info.revocation_endpoint)
      if (url.origin !== issuer || url.username || url.password || url.search || url.hash) return false
      const signal = AbortSignal.timeout(10_000)
      const status = await beforeAbort(signal, async () => {
        const res = await fetchFn(url.href, {
          ...opts, signal,
          ...form({ token: active.credentials.refresh, token_type_hint: 'refresh_token', client_id: active.client }),
        })
        await res.body?.cancel()
        return res.status
      })
      if (status === 200) return true
      if (status < 500) return false
    } catch {}
  }
  return false
}
