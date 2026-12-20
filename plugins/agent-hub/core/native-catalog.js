// The native adapter remains the only owner of these routes, keys and streams.
import { isDeepStrictEqual } from 'node:util'
import { getService } from './policy.js'

const newest = (a, b) => b.localeCompare(a, 'en', { numeric: true })
const idPattern = /^[a-z0-9][a-z0-9._/-]{0,119}$/i
const openAI = /^gpt-(\d+)(?:\.\d+)?(?:-([a-z]+))?$/
function selectOpenAI(ids) {
  const families = new Map()
  for (const id of [...ids].sort(newest)) {
    const m = openAI.exec(id)
    if (!m || +m[1] < 6 || /^(audio|realtime|search|healthcare|image|preview|transcribe|tts|codex)$/.test(m[2])) continue
    const family = m[2] || 'standard'
    if (!families.has(family)) families.set(family, id)
  }
  return [...families.values()]
}
function selectChat(ids) {
  return ids.filter(id => !/(?:^|[-_.])(image|audio|asr|tts|video|realtime|embedding|embed|rerank|moderation|decision|vision-only)(?:[-_.]|$)|^(?:happywan|wan\d)/i.test(id))
    .filter(id => !/-\d{4}(?:-\d\d-\d\d)?$/.test(id) || !ids.includes(id.replace(/-\d{4}(?:-\d\d-\d\d)?$/, '')))
    .sort(newest)
}
export const sources = {
  openai: { title: 'OpenAI API', url: 'https://api.openai.com/v1', ref: 'OPENAI_API_KEY', api: 'openai-responses', select: selectOpenAI },
  'qwen-token-plan-individual': { title: 'Qwen Token Plan', url: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', ref: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', api: 'openai-completions', select: selectChat },
  'kimi-coding': { title: 'Kimi for Coding', url: 'https://api.kimi.com/coding/v1', ref: 'KIMI_API_KEY', api: 'openai-completions', select: selectChat },
}
export function normalizeCatalogs(raw = {}) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const id of Object.keys(sources)) {
    if (!Object.hasOwn(raw, id) || !Array.isArray(raw[id])) continue
    out[id] = [...new Set(raw[id].filter(m => typeof m === 'string' && idPattern.test(m)))]
  }
  return out
}
export function mergeCatalog(id, profile, ids, pins = [], current) {
  const source = sources[id]
  const selected = source.select(ids)
  if (!selected.length) return null
  const old = new Map((profile.models || []).map(m => [m.id, m]))
  // Never discard custom model settings, user pins or the configured default.
  const keep = [...old.keys()].filter(m => id !== 'openai' || !isGenerated(old.get(m)))
  const order = id === 'openai' ? [...selected, ...keep] : [...keep, ...selected]
  const keys = new Set([...order, ...pins.filter(m => ids.includes(m) || old.has(m)), ...Object.keys(profile.modelOverrides || {})])
  if (current && (old.has(current) || ids.includes(current))) keys.add(current)
  const models = [...keys].map(m => {
    const prior = old.get(m)
    if (prior && (id !== 'openai' || !isGenerated(prior))) return prior
    return { ...modelDefaults(id, m), ...profile.modelOverrides?.[m] }
  })
  const { modelOverrides, ...rest } = profile
  return { ...rest, displayName: rest.displayName || source.title, api: source.api, baseURL: source.url, models }
}
function modelDefaults(provider, id) {
  if (provider === 'openai' && /^gpt-\d+(?:\.\d+)?-(astra|sol|terra)$/.test(id)) {
    const metadata = {}
    if (['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra'].includes(id)) {
      metadata.contextWindow = 1050000
    }
    const name = id.replace(/^gpt-/, 'GPT-').replace(/-([a-z])/, (_,c) => ' ' + c.toUpperCase())
    return { id, name, input: ['text','image'], contextWindow: 272000, maxTokens: 128000, ...metadata,
      reasoningEfforts: { low:'low', medium:'medium', high:'high', xhigh:'xhigh', max:'max' } }
  }
  return { id }
}
function isGenerated(entry) {
  const current = modelDefaults('openai', entry.id)
  if (isDeepStrictEqual(entry, current)) return true
  // Upgrade only the exact automatically generated profile of the first sync.
  if (!current.name) return false
  const {name, ...previous} = current
  return isDeepStrictEqual(entry, {...previous, contextWindow:272000})
}

export class NativeCatalogs {
  constructor(hub) {
    this.hub = hub
    this.status = new Map()
    this.pending = new Map()
    this.stop = new AbortController()
  }
  editor() { return getService(this.hub.ctx, 'configEditor') }
  entry() {
    return Array.from(this.editor()?.entries?.() ?? []).find(e =>
      e.options?.name === '@deepseek-ai/dsh-llm-pi-ai' && !e.options.disabled)
  }
  profiles() { return this.entry()?.options?.config?.providers || {} }
  list() {
    const profiles = this.profiles()
    return Object.entries(sources).map(([id, s]) => ({
      id, title:s.title, connected:Boolean(profiles[id]), managed:Object.hasOwn(this.hub.config.catalogs,id),
      pins:this.hub.config.catalogs[id] || [], models:profiles[id]?.models?.map(m => m.id) ?? [],
      pending:this.pending.has(id), ...this.status.get(id),
    }))
  }
  async connect(id, value) {
    if (!Object.hasOwn(sources,id)) throw Error('Unsupported provider')
    const entry = this.entry()
    if (!entry) throw Error('DSH pi-ai is unavailable')
    const s = sources[id]
    const profile = this.profiles()[id]
    if (profile?.baseURL && profile.baseURL !== s.url) throw Error('Custom endpoint. Keep this route in Settings → Models.')
    if (this.hub.config.providers.some(p => p.enabled && p.baseURL === s.url)) throw Error('Provider already connected in Agent Hub')
    const ref = profile?.apiKeyEnv || s.ref
    if (value) await this.hub.auth.saveApiKey(ref, value)
    if (!profile) {
      if (!(await getService(this.hub.ctx,'credentials')?.resolve(ref))?.value) throw Error('API key required')
      await this.editor().edit(entry, cfg => {
        if (cfg.providers?.[id]) throw Error('Provider changed')
        return { ...cfg, providers:{...cfg.providers, [id]:{apiKeyEnv:ref, api:s.api, baseURL:s.url}} }
      })
    }
  }
  refresh(id) {
    if (!Object.hasOwn(sources,id) || !Object.hasOwn(this.hub.config.catalogs,id)) return
    if (this.pending.has(id)) return this.pending.get(id)
    const task = this.sync(id).catch(() => this.fail(id,'sync')).finally(() => this.pending.delete(id))
    this.pending.set(id,task)
    return task
  }
  fail(id,error) { this.status.set(id,{...this.status.get(id),error}) }
  async sync(id) {
    const entry = this.entry()
    const profile = entry?.options?.config?.providers?.[id]
    if (!profile) return this.fail(id,'disconnected')
    const s = sources[id]
    if ((profile.baseURL && profile.baseURL !== s.url) || (profile.api && profile.api !== s.api) ||
        (id === 'qwen-token-plan-individual' && !profile.baseURL)) return this.fail(id,'endpoint')
    const key = (await getService(this.hub.ctx,'credentials')?.resolve(profile.apiKeyEnv || s.ref))?.value
    if (!key) return this.fail(id,'key')
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(12000)])
    const response = await fetch(s.url+'/models', { headers:{Authorization:'Bearer '+key},redirect:'error',signal })
    if (!response.ok) return this.fail(id,'HTTP '+response.status)
    const data = (await response.json()).data
    if (!Array.isArray(data) || data.length > 5000) return this.fail(id,'format')
    const ids = [...new Set(data.map(m => m?.id).filter(m => typeof m === 'string' && idPattern.test(m)))]
    const def = getService(this.hub.ctx,'agentDefaultModel')?.currentSelection?.()
    const selected = def?.provider === id ? def.model : null
    if (selected && !ids.includes(selected) && !profile.models?.some(m => m.id === selected)) return this.fail(id,'default')
    const next = mergeCatalog(id,profile,ids,this.hub.config.catalogs[id],selected)
    if (!next) return this.fail(id,'empty')
    if (!isDeepStrictEqual(profile,next)) {
      await this.editor().edit(entry, cfg => {
        if (signal.aborted || this.hub.disposed || !isDeepStrictEqual(cfg.providers?.[id],profile)) throw Error('Stale catalog')
        return {...cfg, providers:{...cfg.providers,[id]:next}}
      })
      this.hub.ctx.emit?.('llm/models-updated',id)
    }
    const available = selectChat(ids).filter(m => id !== 'openai' || /^(gpt-[0-9]|o\d)/.test(m) && !/healthcare|search|preview|instruct|chat-latest|transcribe|tts/.test(m))
    this.status.set(id,{updatedAt:Date.now(),available, count:ids.length, added:next.models.filter(m => !(profile.models||[]).some(p => p.id===m.id)).map(m => m.id)})
  }
  async refreshAll() {
    for (const id of Object.keys(this.hub.config.catalogs)) {
      if (this.stop.signal.aborted) return
      await this.refresh(id)
    }
  }
}
