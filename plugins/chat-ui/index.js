import { guidance } from './prompt.js'
export const name = 'intelligent-ui'
export const inject = ['systemPrompt','storageDomain','connection','sessionQuery','sessions']
export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'intelligent-ui:format',
    retirement: 'The interactive chat renderer is unavailable. Use ordinary Markdown.',
    order: 451,
    text: context => context.agent ? guidance : '',
  })
  if(ctx.storageDomain)return import('./host.js').then(({register})=>register(ctx))
}
