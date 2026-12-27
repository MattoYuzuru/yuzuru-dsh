import { guidance } from './prompt.js'

let CordisService = null
try {
  const mod = await import('@deepseek-ai/cordis')
  if (typeof mod?.Service === 'function') CordisService = mod.Service
} catch {
  // Standalone test runtime without @deepseek-ai/cordis
}

export const name = 'intelligent-ui'
export const inject = ['systemPrompt', 'storageDomain', 'connection', 'sessionQuery', 'sessions']
export const provide = ['chatUi']

function isPrimaryChatContext(context) {
  if (!context || !context.agent) return false
  if (context.isSubagent === true) return false
  if (context.agent?.isSubagent === true) return false
  if (context.subagent) return false
  if (typeof context.scope === 'string' && context.scope.startsWith('subagent')) return false
  if (context.session?.parentId) return false
  if (typeof context.session?.origin === 'string' && context.session.origin.includes('subagent')) return false
  return true
}

function createChatUiService() {
  return Object.freeze({
    version: '0.3.3',
    getGuidance({ surface } = {}) {
      if (surface && surface !== 'host' && surface !== 'external') return ''
      return guidance
    },
  })
}

function registerChatUiService(ctx, api) {
  if (CordisService && typeof ctx?.provide === 'function') {
    class ChatUiService extends CordisService {
      constructor(targetCtx) {
        super(targetCtx, 'chatUi', true)
      }
      get version() { return api.version }
      getGuidance(options) { return api.getGuidance(options) }
    }
    new ChatUiService(ctx)
  } else if (ctx && typeof ctx === 'object') {
    if (typeof ctx.provide === 'function') {
      try { ctx.provide('chatUi', api) } catch {}
    }
    if (typeof ctx.set === 'function') {
      try { ctx.set('chatUi', api) } catch {}
    }
    if (ctx.fiber === undefined) {
      ctx.chatUi = api
    }
  }
}

export function apply(ctx) {
  const api = createChatUiService()
  registerChatUiService(ctx, api)

  ctx.systemPrompt.section({
    name: 'intelligent-ui:format',
    retirement: 'The interactive chat renderer is unavailable. Use ordinary Markdown.',
    order: 451,
    interpolate: false,
    text: context => (isPrimaryChatContext(context) ? guidance : ''),
  })

  if (ctx.storageDomain) {
    return import('./host.js').then(({ register }) => register(ctx))
  }
}
