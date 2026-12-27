// Text-only public Responses API route. No background usage, automatic model
// selection, model tools, desktop credentials or metered fallback requests.
import { createHash } from 'node:crypto'
import { beforeAbort } from '../http-utils.js'
import { checkedProfile, failure, openRecords } from './records.js'
import { catalog, renew, resource } from './client.js'

const day = 86400_000
const validCredentials = (row, owner) => row?.credentials && row.owner === String(owner)
const suffix = str => createHash('sha256').update(str).digest('hex').slice(0, 20)
export const isPlanId = id => typeof id === 'string' && /^siwc-[0-9a-f]{20}-[0-9a-f]{20}$/.test(id)

function modelsFor(row, settings) {
  if (!row?.credentials) return []
  const account = suffix([settings.profile, row.client, row.subject].join('\0'))
  return row.models.filter(model => settings.models.includes(model.slug)).map(model => ({
    id: 'siwc-' + account + '-' + suffix(model.slug),
    title: 'ChatGPT · ' + settings.profile + ' · ' + model.title,
    protocol: 'siwc', model: model.slug, tier: 'subscription', account,
  }))
}

function terminalError(error) {
  const limits = ['subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable']
  throw failure(limits.includes(error?.code) ? 'plan_limit' : 'incomplete')
}

async function readEvents(response, signal) {
  if (!response.ok || response.redirected || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel()
    throw failure(response.status === 429 ? 'plan_limit' : response.status === 401 || response.status === 403 ? 'plan_login' : 'unavailable')
  }
  let pending = '', text = '', size = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for await (const chunk of response.body) {
    signal.throwIfAborted()
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw failure('incomplete')
    pending += decoder.decode(chunk, { stream: true })
    const frames = pending.split(/\r?\n\r?\n/)
    pending = frames.pop()
    for (const raw of frames) {
      const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
      if (!data || data === '[DONE]') continue
      const event = JSON.parse(data)
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        text += event.delta
        if (text.length > 16_000) throw failure('incomplete')
      } else if (['response.failed', 'response.incomplete', 'response.refusal.delta', 'error'].includes(event.type)) {
        terminalError(event.response?.error ?? event.error ?? event)
      } else if (event.type === 'response.completed') {
        if (!text.trim() || event.response?.status !== 'completed' || event.response.error) throw failure('incomplete')
        return text.trim()
      }
    }
  }
  throw failure('incomplete')
}

function withoutCredentials(text, credentials) {
  let safe = text
  for (const value of [credentials.access, credentials.refresh, credentials.idToken]) {
    if (value) safe = safe.replaceAll(value, '[REDACTED]')
  }
  return safe
}

export function createPlan({ config, fetchFn = fetch, now = Date.now }) {
  const remote = config?.telegramRemote
  const settings = remote?.chatgptPlan
  if (remote?.enabled !== true || settings?.enabled !== true || !Array.isArray(settings.models)
    || !settings.models.length || settings.models.length > 10 || !Number.isInteger(settings.dailyRequests)
    || settings.dailyRequests < 1 || settings.dailyRequests > 100) return null
  let alias
  try { alias = checkedProfile(settings.profile) } catch { return null }
  const eligible = row => remote.enabled === true && remote.chatgptPlan === settings &&
    settings.enabled === true && settings.profile === alias && validCredentials(row, remote.ownerId)
  // Opening a missing registration is read-only and never initializes a
  // credential store or starts an authorization flow on a background daemon.
  const read = () => {
    const records = openRecords(settings.directory)
    try { return records.read(alias) } finally { records.close() }
  }
  const locked = async (fn, signal) => {
    const records = openRecords(settings.directory)
    try {
      return await records.update(alias, row => {
        if (!eligible(row)) throw failure()
        return fn(row)
      }, signal)
    } finally { records.close() }
  }
  const routes = () => {
    try {
      const row = read()
      return eligible(row) ? modelsFor(row, settings) : []
    } catch { return [] }
  }
  async function refreshCatalog(signal) {
    if (!routes().length) return
    const row = await locked(old => renew(old, { fetchFn, signal, now }), signal)
    const models = await catalog(fetchFn, row.credentials, signal)
    await locked(saved => {
      signal.throwIfAborted()
      if (saved.session !== row.session) throw failure()
      return { ...saved, models, catalogAt: now() }
    }, signal)
  }
  async function ask({ id, messages, signal, authorize }) {
    const timeout = AbortSignal.timeout(90_000)
    const guard = AbortSignal.any([signal, timeout])
    let row
    try {
      guard.throwIfAborted()
      authorize()
      row = await locked(async current => {
        if (!modelsFor(current, settings).some(m => m.id === id)) throw failure()
        const uses = current.uses.filter(at => at > now() - day)
        if (uses.length >= settings.dailyRequests) throw failure('plan_limit')
        const fresh = await renew(current, { fetchFn, now, signal: guard })
        return { ...fresh, uses: [...uses, now()] }
      }, guard)
      const route = modelsFor(row, settings).find(entry => entry.id === id)
      const active = () => {
        guard.throwIfAborted()
        authorize()
        const latest = read()
        if (!eligible(latest) || latest.session !== row.session || !route || !settings.models.includes(route.model)) throw failure()
      }
      const safe = value => withoutCredentials(String(value), row.credentials)
      const response = await beforeAbort(guard, () => {
        active()
        return fetchFn(resource + '/responses', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: guard,
          headers: { authorization: 'Bearer ' + row.credentials.access, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({
            model: route.model, stream: true, store: false,
            instructions: messages.filter(m => m.role === 'system').map(m => safe(m.content)).join('\n'),
            input: messages.filter(m => ['user', 'assistant'].includes(m.role)).map(m => ({ role: m.role, content: safe(m.content) })),
          }),
        })
      })
      const text = await beforeAbort(guard, () => readEvents(response, guard))
      active()
      return safe(text)
    } catch (error) {
      signal.throwIfAborted()
      if (timeout.aborted) throw failure('timeout')
      const known = ['plan_login', 'plan_limit', 'plan_permission', 'incomplete', 'unavailable', 'expired', 'private']
      throw failure(known.includes(error?.code) ? error.code : 'unavailable')
    }
  }
  return { routes, ask, refreshCatalog }
}
