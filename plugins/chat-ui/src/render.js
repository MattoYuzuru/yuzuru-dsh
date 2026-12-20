import {mountChart} from './chart.js'
import {mountDiagram} from './diagram.js'
import {mountCinema} from '../cinema/view.js'
import {mountWidget,validateWidget} from './widgets.js'
import {mountA2UI} from './a2ui.js'
import {mountVisual} from './visual.js'
import {parseVisualSource} from './visual-source.js'
import {storageKey,snapshot,parseData,prune} from './state.js'

const renderers=new Map([['mermaid',mountDiagram],['dsh-chart',mountChart],['dsh-ui',mountWidget],['a2ui',mountA2UI],['dsh-visual',mountVisual]])
export const languages=[...renderers.keys()]
let pruned=false
const css=`
:host{display:block;min-width:0;max-width:100%;font-family:var(--dsw-font-family,system-ui,sans-serif);font-size:14px;line-height:1.45;text-align:left;white-space:normal;color:var(--dsw-alias-label-primary,#182034)}
:host([data-iu-dark]){color:var(--dsw-alias-label-primary,#f0f3f9);color-scheme:dark;--iu-line:#454955;--iu-layer:#23252d;--iu-hover:#333744;--iu-muted:#c2c8d8}
.iu-box{border:1px solid var(--dsw-alias-border-l2,var(--iu-line,#dfe3eb));border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-alias-bg-layer-1,var(--iu-layer,#fff));min-width:0;overflow:hidden;isolation:isolate}
.iu-main{min-width:0;overflow-wrap:anywhere;position:relative}
.iu-controls{padding:5px 10px;display:flex;flex-flow:row wrap;gap:4px;justify-content:flex-end;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary,var(--iu-muted,#515f73));border-top:1px solid var(--dsw-alias-border-l2,var(--iu-line,#e3e7ed))}
.iu-controls output{margin-right:auto;overflow-wrap:anywhere;max-width:100%}
.iu-inline>.iu-controls output:not(:empty){flex:1 1 220px}
.iu-controls button,.iu-diagram button{font:inherit;color:inherit;cursor:pointer;background:none;border:0;border-radius:8px;min-height:28px;padding:4px 8px}
.iu-controls button:hover,.iu-diagram button:hover{background:var(--iu-hover,#eef2f8)}
.iu-code{max-height:300px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;font:12px/1.6 ui-monospace,monospace;margin:0;padding:16px}
.iu-error{font:14px/1.5 system-ui;padding:14px;overflow-wrap:anywhere}
.iu-inline{border:0;border-radius:0;background:transparent;overflow:visible}
.iu-inline>.iu-controls{border-top:0;padding:4px 2px 0;font-size:11px}
.iu-inline[data-iu-lang="dsh-visual"]>.iu-controls{padding-top:2px}
.iu-inline>.iu-controls button{min-height:24px;padding:2px 6px;font-size:11px}
.iu-inline>.iu-code{margin:6px 0;border:1px solid var(--dsw-alias-border-l2,var(--iu-line,#dfe3eb));border-radius:10px;background:var(--dsw-alias-bg-layer-1,var(--iu-layer,#fff))}
.iu-inline .iu-error{margin:0;border:1px solid var(--dsw-alias-border-l2,var(--iu-line,#dfe3eb));border-radius:12px;background:var(--dsw-alias-bg-layer-1,var(--iu-layer,#fff))}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid #5689fb;outline-offset:2px}
`
export function mount(element,lang,source,options={}) {
  const shadow=element.shadowRoot || element.attachShadow({mode:'open'})
  const doc=element.ownerDocument
  const make=(tag,cls)=>{const e=doc.createElement(tag);if(cls)e.className=cls;return e}
  const style=make('style'),box=make('div','iu-box'),root=make('div','iu-main'+(lang==='mermaid'?' iu-diagram':'')),code=make('pre','iu-code'),controls=make('div','iu-controls'),status=make('output')
  box.dataset.iuLang=lang
  if(['mermaid','dsh-chart','dsh-visual'].includes(lang))box.classList.add('iu-inline')
  style.textContent=css
  code.hidden=true;code.textContent=source
  controls.append(status)
  box.append(root,code,controls)
  shadow.replaceChildren(style,box)
  element.toggleAttribute('data-iu-dark',Boolean(options.dark))
  let cleanup,storage,active=true
  try{storage=window.localStorage}catch{}
  if(!pruned){prune(storage);pruned=true}
  const key=storageKey(options.key,lang,source)
  const data=options.draft??snapshot(key,storage)
  if(options.unavailable)status.textContent="Host недоступен. Изменения останутся только на экране."
  const add=(text,action)=>{
    const b=make('button');b.type='button';b.textContent=text
    b.onclick=async()=>{try{await action()}catch(e){status.textContent=e.message||'Действие недоступно'}}
    controls.append(b);return b
  }
  const toggle=add('Исходник',()=>{code.hidden=!code.hidden;toggle.textContent=code.hidden?'Исходник':'Свернуть'})
  add('Скопировать',async()=>{await navigator.clipboard.writeText(source);status.textContent='Скопировано'})
  const reset=add('Сбросить',async()=>{await data.clear();if(!active)return;options.invalidate?.();cleanup?.();cleanup=undefined;root.replaceChildren();reset.hidden=true;data.state={};status.textContent='Сброшено';show()})
  reset.hidden=!Object.keys(data.state).length
  function fail(message){
    if(!active)return
    element.dataset.iuStatus='error'
    const error=make('div','iu-error');error.setAttribute('role','alert');error.textContent=message
    root.replaceChildren(error);code.hidden=false;toggle.textContent='Свернуть'
  }
  function ready(notice){
    if(!active)return
    element.dataset.iuStatus='ready'
    if(notice)status.textContent=notice
  }
  function show(){
    element.dataset.iuStatus='loading'
    try {
      if(!renderers.has(lang)||typeof source!=='string'||source.length>65536)throw Error('Формат или размер блока не поддерживается.')
      const {value,notice}=lang==='dsh-visual'?parseVisualSource(source):{value:lang==='mermaid'?source:parseData(source)}
      const cinema=lang==='dsh-ui' && value?.template==='cinema'
      if(cinema)validateWidget(value)
      const renderer=cinema?mountCinema:renderers.get(lang)
      cleanup=renderer(root,value,{
        cinema:options.cinema,
        dark:Boolean(options.dark),state:data.state,ready,fail,add,
        save: !key&&!options.draft ? undefined : async(next)=>{
          if(!active)return false
          try{await data.save(next);if(!active)return false;reset.hidden=false;status.textContent=options.draft?'Сохранено в Harness':'Сохранено на этом устройстве';return true}
          catch(e){status.textContent=e.message||'Сохранение не подтверждено';return false}
        },
        reply:options.reply&&((text)=>{
          if(!active||typeof text!=='string'||!text.trim()||text.length>4096)return false
          const ok=options.reply(text)!==false
          status.textContent=ok?'Черновик готов':'Не удалось вставить текст. Проверьте поле ввода.'
          return ok
        })
      })
      if(lang!=='mermaid')ready(notice)
    }catch(e){fail(String(e.message||'Не удалось показать блок.').slice(0,200))}
  }
  show()
  return ()=>{active=false;cleanup?.();shadow.replaceChildren();delete element.dataset.iuStatus}
}
