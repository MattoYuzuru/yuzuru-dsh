import { buildKvCacheSafeInjectPlan } from './llm-client.js'
import { isMacOnlyCompartment } from './sync-engine.js'

const ID = /^[A-Za-z0-9._-]{1,64}$/
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const fail = code => { throw Object.assign(new Error(code), { code }) }

function validateMedia(media) {
  if (!media) return
  const { kind, mime, bytes, duration } = media
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 12 * 1024 * 1024) fail('media')
  if (kind === 'photo' && ['image/jpeg', 'image/png'].includes(mime)) return
  if (!Number.isFinite(duration) || duration < 0 || duration > 180) fail('media')
  if (kind === 'voice' && mime === 'audio/ogg') return
  if (kind === 'video_note' && mime === 'video/mp4') return
  fail('media')
}

function efforts(route) {
  if (route.protocol !== 'openai' || !Array.isArray(route.efforts)) return []
  return [...new Set(route.efforts.filter(e => EFFORTS.has(e)))]
}

/**
 * Private Telegram conversations. No desktop RPC, scheduler mission, tool execution
 * or automatic injection of unrelated cloud memories. Only server-defined identities
 * and pinned routes are eligible, even if a transport callback contains stale IDs.
 */
export function createCloudAdapter({ store, runner, llmClient, vault, config }) {
  const options = config.telegramRemote || {}
  const historyKey = (id, channelId) => {
    if (typeof channelId !== 'string' || !ID.test(channelId)) fail('unavailable')
    return `telegram_history:${options.ownerId}:${channelId}:${id}`
  }
  const active = new Map()
  const clean = text => vault.redactor.redactString(String(text || ''))
    .replace(/\b\d{5,16}:[\w-]{25,}\b/g, '[REDACTED]')
  const definitions = options.bots ?? [{ id: 'cloud', title: 'Cloud Dot' }]
  const routeIds = Array.isArray(options.routeIds) ? options.routeIds : []
  const botList = () => (Array.isArray(definitions) ? definitions : [])
    .filter(b => typeof b?.id === 'string' && ID.test(b.id) && clean(b.id) === b.id
      && definitions.filter(other => other?.id === b.id).length === 1 && !store.isTombstoned(b.id))
    .filter(b => {
      const row = store.getBot(b.id)
      return !isMacOnlyCompartment(b.compartment, b) && (!row ||
        (['CloudAutonomous', 'HybridPreferLocal'].includes(row.locality)
          && !isMacOnlyCompartment(row.config?.compartment, row.config)))
    })
    .map(b => {
      const row = store.getBot(b.id)
      return {
        id: b.id,
        title: clean(b.title || row?.name || b.id).slice(0, 80),
        paused: b.paused === true || row?.enabled === false ||
          (row?.config?.status !== undefined && row.config.status !== 'active'),
      }
    })
  const routes = () => (llmClient?.selectRoutes({ remote: true }) || [])
    .filter(r => typeof r.id === 'string' && ID.test(r.id) && clean(r.id) === r.id && routeIds.includes(r.id))
  const stopped = () => options.enabled !== true || runner.atc.isStopped()
  function assertActive(botId) {
    if (stopped()) fail('paused')
    const bot = botList().find(b => b.id === botId)
    if (!bot) fail('unavailable')
    if (bot.paused) fail('paused')
  }
  function turns(botId, channelId) {
    const data = store.getKv(historyKey(botId, channelId), [])
    return Array.isArray(data) ? data.slice(-16)
      .filter(m => ['user', 'assistant'].includes(m?.role) && typeof m.text === 'string')
      .map(m => ({ role: m.role, text: clean(m.text).slice(0, 2048) })) : []
  }

  return {
    async describe({ botId, modelId, effort } = {}) {
      const bots = botList()
      const bot = bots.find(b => b.id === botId) || bots.find(b => !b.paused) || bots[0]
      const models = routes().map(r => ({
        id: r.id, title: `${clean(r.title || r.model).slice(0, 72)} · ${r.tier === 'cash' ? 'API $' : 'план'}`,
        efforts: efforts(r),
      }))
      const model = models.find(m => m.id === modelId) || models[0]
      return {
        bots, botId: bot?.id || '', models, modelId: model?.id || '',
        effort: model?.efforts.includes(effort) ? effort : model?.efforts[0] || '',
        paused: stopped() || !bot || bot.paused,
        detail: models.length ? 'Dots Cloud · диалог без доступа к компьютеру'
          : 'Проверьте разрешённые модели, ключи и дневной бюджет Dots Cloud.',
      }
    },

    async history({ botId, channelId }) {
      assertActive(botId)
      return turns(botId, channelId)
    },

    async cancel({ requestId, botId }) {
      const job = active.get(botId)
      if (job?.requestId === requestId) job?.controller.abort()
    },

    async ask({ botId, modelId, effort, text, media, signal, channelId, requestId, onProgress }) {
      assertActive(botId)
      const key = historyKey(botId, channelId)
      if (active.has(botId)) fail('unavailable')
      const route = routes().find(r => r.id === modelId)
      if (!route) {
        if (routeIds.includes(modelId) && llmClient?.routes.some(r => r.id === modelId && r.tier === 'cash')) fail('budget')
        fail('unavailable')
      }
      if (effort && !efforts(route).includes(effort)) fail('unavailable')
      validateMedia(media)
      const photo = media?.kind === 'photo' ? media : null
      if (photo && route.vision !== true) fail('vision')
      const controller = new AbortController()
      const combined = AbortSignal.any([controller.signal, signal, runner.atc.stopSignal].filter(Boolean))
      const authorize = () => {
        combined.throwIfAborted()
        assertActive(botId)
      }
      const request = { signal: combined, authorize }
      active.set(botId, { requestId, controller })
      try {
        authorize()
        let transcript
        if (media && !photo) {
          const routeId = options.transcriptionRouteId
          if (!routeId) fail('transcription')
          await onProgress?.(media.kind === 'voice' ? 'Расшифровываю голосовое…' : 'Расшифровываю звук из кружка…')
          authorize()
          transcript = clean(await llmClient.completeRemote({ ...request, routeId, audio: media })).slice(0, 12000)
        }
        authorize()
        const prompt = [clean(text).trim(), transcript].filter(Boolean).join('\n\n')
          || (photo ? 'Опиши фотографию.' : '')
        if (!prompt) fail('unavailable')
        const recent = turns(botId, channelId)
        const bot = definitions.find(b => b.id === botId)
        const messages = buildKvCacheSafeInjectPlan({
          frozenSystemPrompt: clean(bot.prompt || 'Ты облачный помощник Dots. Отвечай на языке пользователя. У тебя нет доступа к компьютеру или внешним инструментам.').slice(0, 8192),
          recentTurns: recent.map(m => ({ role: m.role, content: m.text })),
          userPrompt: prompt.slice(0, 16384),
        })
        const answer = clean(await llmClient.completeRemote({
          ...request, routeId: route.id, messages, effort, photo,
        })).slice(0, 16000)
        authorize()
        recent.push({ role: 'user', text: prompt.slice(0, 2048) }, { role: 'assistant', text: answer.slice(0, 2048) })
        store.setKv(key, recent.slice(-16))
        return { text: answer, ...(transcript ? { transcript } : {}) }
      } catch (error) {
        if (stopped() || runner.atc.stopSignal?.aborted) fail('paused')
        if (combined.aborted) throw new DOMException('Cancelled', 'AbortError')
        fail(['paused', 'transcription', 'vision', 'media', 'budget', 'timeout'].includes(error?.code)
          ? error.code : 'unavailable')
      } finally {
        active.delete(botId)
      }
    },
  }
}
