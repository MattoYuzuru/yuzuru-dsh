import {connectWidget} from './remote.js'
import {fenceScope,fallbackScope} from './state.js'
import React from 'react'
import {mount,languages} from './render.js'
import {detectJsonFence} from './fallback.js'

const slot='conversation.chat.markdown.fence'
export const inject=['slots']
export function apply(ctx){
  ctx.slots.inject('plugins.bundle.config',()=>ctx.slots.register({
    name:'plugins.bundle.config',key:'@local/dsh-chat-ui'
  },Settings))
  for(const key of languages)ctx.slots.inject(slot,()=>ctx.slots.register({
    name:slot,key,id:'@local/dsh-chat-ui/'+key,
    inject:sessionId=>({iuSession:sessionId})
  },Fence))
  ctx.slots.inject(slot,()=>ctx.slots.register({
    name:slot,key:'json',id:'@local/dsh-chat-ui/json-fallback',
    inject:sessionId=>({iuSession:sessionId})
  },JsonFallbackFence))
}
function JsonFallbackFence({code,streaming,children,iuSession}){
  const detected=React.useMemo(()=>streaming?null:detectJsonFence(code),[code,streaming])
  if(!detected)return children
  return React.createElement(MountedFallback,{lang:detected,code,iuSession})
}
function MountedFallback({lang,code,iuSession}){
  const ref=React.useRef(null)
  React.useEffect(()=>{
    const el=ref.current
    if(!el)return
    const key=fallbackScope(el,iuSession)
    let stop,dark,disposed=false
    function render(){
      if(disposed)return
      const next=document.body.hasAttribute('data-ds-dark-theme')
      if(next===dark)return
      dark=next;stop?.()
      stop=mount(el,lang,code,{dark,key})
    }
    render()
    const watch=new MutationObserver(render)
    watch.observe(document.body,{attributes:true,attributeFilter:['data-ds-dark-theme']})
    return ()=>{disposed=true;watch.disconnect();stop?.()}
  },[lang,code,iuSession])
  return React.createElement('div',{ref,'data-iu-fallback':lang})
}
function Fence({lang,code,streaming,children,iuSession,inputActions}){
  const ref=React.useRef(null)
  React.useEffect(()=>{
    const el=ref.current
    if(!el||streaming)return
    const key=fenceScope(el,iuSession)
    const reply=key && inputActions && ((text)=>{
      const span=inputActions.captureInsertion()
      return inputActions.insertText((span.end?'\n':'')+'По данным виджета: '+text+'\n',{...span,start:span.end})
    })
    let stop,dark,disposed=false,watch,repaint
    const interactive=lang==='dsh-ui'||lang==='a2ui'
    const hydrate=async()=>{
      let remote={}
      if(key && interactive){
        el.dataset.iuStatus='loading'
        try{remote=await connectWidget(key,lang,code)}
        catch{remote={unavailable:true}}
      }
      if(disposed)return
      function render(){
        if(disposed)return
        const next=document.body.hasAttribute('data-ds-dark-theme')
        if(next===dark)return
        if(remote.draft?.busy){
          clearTimeout(repaint);repaint=setTimeout(render,80)
          return
        }
        dark=next;stop?.()
        stop=mount(el,lang,code,{dark,key:interactive?null:key,reply:remote.draft?reply:undefined,...remote})
      }
      render()
      watch=new MutationObserver(render)
      watch.observe(document.body,{attributes:true,attributeFilter:['data-ds-dark-theme']})
    }
    void hydrate()
    return ()=>{disposed=true;clearTimeout(repaint);watch?.disconnect();stop?.()}
  },[lang,code,streaming,iuSession,inputActions])
  if(streaming)return React.createElement('span',{'data-iu-fence':lang,'aria-busy':true,style:{opacity:.7,fontSize:13}},'Готовлю визуализацию…')
  if(!code||code.length>65536)return children
  return React.createElement('div',{ref,'data-iu-fence':lang})
}

import {changeHub} from './bridge.js'
import {guidance} from '../prompt.js'
function Settings(){
  const h=React.createElement
  const [status,setStatus]=React.useState('')
  const [busy,setBusy]=React.useState(false)
  const button=(label,fn)=>h('button',{type:'button',disabled:busy,style:{padding:'9px 14px',border:'1px solid var(--dsw-alias-border-l2,#aaa)',borderRadius:12,cursor:'pointer',color:'inherit',background:'transparent'},onClick:async()=>{
    setBusy(true);setStatus('')
    try{setStatus(await fn())}catch(e){setStatus(e.message)}finally{setBusy(false)}
  }},label)
  return h('section',{style:{maxWidth:720,padding:20,lineHeight:1.55,overflowWrap:'anywhere'}},
    h('h2',null,'Intelligent UI'),
    h('p',null,'Попросите собрать визуальный конспект презентации, нарисовать схему, сравнить числа на графике или показать калькулятор ипотеки. Встроенным провайдерам Harness инструкция уже передаётся.'),
    h('h3',null,'Внешние агенты через Agent Hub'),
    h('p',null,'Agent Hub 0.3.4 и новее передаёт эту инструкцию всем внешним маршрутам сам: Antigravity, Claude Code, Codex, Gemini CLI и любым агентам, которых вы добавите позже. Нажимать ничего не нужно. Отключить подсказки можно для отдельного маршрута в его параметрах в Agent Hub.'),
    h('p',null,'Кнопки ниже нужны только для Agent Hub 0.3.2 и старше: они добавляют инструкцию в общее поле делегирования. Если вы добавляли её раньше, в 0.3.4 она не дублируется, но её можно убрать.'),
    h('details',null,h('summary',{style:{cursor:'pointer'}},'Текст инструкции'),h('pre',{style:{whiteSpace:'pre-wrap',maxHeight:280,overflow:'auto'}},guidance)),
    h('div',{style:{display:'flex',flexWrap:'wrap',gap:8,marginBlock:16}},
      button('Добавить в Agent Hub',()=>changeHub(true)),
      button('Убрать из Agent Hub',()=>changeHub(false)),
      button('Скопировать',async()=>{await navigator.clipboard.writeText(guidance);return 'Скопировано'})),
    h('div',{role:'status'},busy?'Проверяем…':status))
}
